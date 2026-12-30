import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { gitBranchSchema, githubRepositorySchema } from "../team-state-schemas.js";
import { ciCheckSchema, ciProjectId, enrollmentDigest, producerKey, type CiHost, type CiSettings, type ProducerKey } from "./ci-config.js";

const prefix = "refs/heads/";
const reportSchema = ciCheckSchema.extend({
  v: z.literal(1),
  reportId: z.uuid(),
  projectId: ciProjectId,
  repository: githubRepositorySchema,
  ref: z.string().refine(ref => ref.startsWith(prefix) && gitBranchSchema.safeParse(ref.slice(prefix.length)).success),
  headSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  executionAttempt: z.int().min(1).max(1000),
  conclusion: z.enum(["failure", "success", "cancelled", "timed_out", "skipped", "neutral", "stale",
    "startup_failure", "action_required", "error", "superseded"]),
  failureClass: z.literal("check-failed").optional(),
  completedAt: z.int().nonnegative(),
  enrollmentSha256: enrollmentDigest.optional(),
}).strict().refine(value => (value.conclusion === "failure") === (value.failureClass !== undefined));

export const resetSchema = ciCheckSchema.extend({ requestId: z.uuid() }).strict();
export type CiReport = z.output<typeof reportSchema>;
export type SignedReport = { raw: Buffer; producer: string; timestamp: string; signature: string; authorization?: string };
export type ReportInput = SignedReport | { projectId: string; body: unknown };
export type AttemptDecision =
  | { outcome: "ignored"; reason: "superseded" }
  | { outcome: "suppressed"; reason: "revision-recorded" | "streak-limit" }
  | { outcome: "cleared" };
export type CiResponse =
  | { status: 200; body:
    | { outcome: "recorded" | "duplicate"; signalId: string }
    | { outcome: "ignored"; reason: "not-terminal-failure" }
    | AttemptDecision }
  | { status: 400; body: { code: "invalid-report" } }
  | { status: 401; body: { code: "unauthenticated" } }
  | { status: 403; body: { code: "project-not-enrolled" | "repository-mismatch" | "ref-not-base" | "check-not-allowed" | "enrollment-mismatch" | "same-identity" } }
  | { status: 409; body: { code: "revision-unknown"; retryAfterSeconds: 60 } }
  | { status: 409; body: { code: "request-conflict" } }
  | { status: 410; body: { code: "signal-gone" } }
  | { status: 429; body: { code: "cooldown" | "rate-limited"; retryAfterSeconds: number } }
  | { status: 503; body: { code: "evidence-unavailable" | "signal-inbox-full" | "attribution-unavailable" } };

export const invalid = { status: 400, body: { code: "invalid-report" } } as const;
export const unavailable = { status: 503, body: { code: "evidence-unavailable" } } as const;
export const notEnrolled = { status: 403, body: { code: "project-not-enrolled" } } as const;

export function parseReport(input: ReportInput): CiReport | undefined {
  const signed = "raw" in input;
  try {
    const body = signed ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.raw)) : input.body;
    const parsed = reportSchema.safeParse(body);
    if (!parsed.success || signed !== (parsed.data.enrollmentSha256 !== undefined)) return;
    if (!signed && parsed.data.projectId !== input.projectId) return;
    return parsed.data;
  } catch { return; }
}

export function attemptKey(report: CiReport, producer: string) {
  const parts = [producer, report.enrollmentSha256 ?? "", report.repository, report.ref,
    report.headSha, report.workflow, report.checkName, String(report.executionAttempt)];
  return "ci1:" + createHash("sha256").update(parts.join("\0")).digest("hex");
}

type Producer = { keys: Map<string, ProducerKey>; tokens: number; last?: number; warnedAt?: number };
type Authentication = { projects: Set<string> } | CiResponse;

export class CiProducers {
  private readonly producers = new Map<string, Producer>();

  constructor(host: CiHost, settings: CiSettings) {
    for (const project of settings.projects) {
      for (const { id, secretFile } of project.producers) {
        const producer = this.producers.get(id) ?? { keys: new Map<string, ProducerKey>(), tokens: 120 };
        producer.keys.set(project.projectId, producerKey(host, secretFile));
        this.producers.set(id, producer);
      }
    }
  }

  status(projectId: string, id: string) {
    const key = this.producers.get(id)!.keys.get(projectId)!;
    return key.ready ? { id, ready: true } : { id, ready: false, reason: key.reason };
  }

  authenticate(input: SignedReport, now: number): Authentication {
    const producer = this.producers.get(input.producer);
    const denied = { status: 401, body: { code: "unauthenticated" } } as const;
    if (!producer) return denied;
    const last = producer.last ?? now;
    producer.tokens = Math.min(120, producer.tokens + Math.max(0, now - last) / 500);
    producer.last = Math.max(last, now);
    if (producer.tokens < 1) return { status: 429, body: { code: "rate-limited", retryAfterSeconds: 1 } };
    producer.tokens--;
    const projects = new Set<string>();
    if (input.authorization === undefined && /^\d{1,12}$/.test(input.timestamp)
      && Math.abs(Math.floor(now / 1000) - Number(input.timestamp)) <= 300 && /^v1=[\da-fA-F]{64}$/.test(input.signature)) {
      const signature = Buffer.from(input.signature.slice(3), "hex");
      const bodyHash = createHash("sha256").update(input.raw).digest("hex");
      const message = ["infinite-ci-v1", input.producer, input.timestamp, bodyHash].join("\n");
      for (const [projectId, key] of producer.keys) {
        if (key.ready && timingSafeEqual(signature, createHmac("sha256", key.secret).update(message).digest())) projects.add(projectId);
      }
    }
    if (projects.size) return { projects };
    if (producer.warnedAt === undefined || now - producer.warnedAt >= 3_600_000) {
      producer.warnedAt = now;
      console.warn("CI report authentication failed for producer " + input.producer + ".");
    }
    return denied;
  }
}
