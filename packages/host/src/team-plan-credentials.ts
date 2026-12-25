import { credentialClass } from "./sprites/guest-credentials.js";
import type { RecordedMissionReport, RecordedMissionReportEnvelope } from "./mission-types.js";
import type { ConsumerHost } from "./team-consumer.js";
import { plannerCorrectionFeedback } from "./team-planning.js";
import type { TeamMember, TeamReport } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Stored } from "./teams.js";

export type CredentialRefusal = Extract<TeamReport, { kind: "plan-credential-refusal" }>;

function scan(value: unknown) {
  return credentialClass({ text: JSON.stringify(value) }) ?? credentialClass({ value });
}

function describe(cls: NonNullable<ReturnType<typeof credentialClass>>): CredentialRefusal["credential"] {
  if (cls === "private-key") return "private key header";
  if (cls === "sprite-token") return "Sprite token";
  if (cls === "access-token") return "access token";
  return "credential";
}

function location(value: unknown, field: string): CredentialRefusal | undefined {
  if (typeof value === "string") {
    const cls = scan(value);
    if (cls) return { kind: "plan-credential-refusal", field: field.replace(/^tasks\[(\d+)\]\./, "task $1 "), credential: describe(cls) };
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = location(item, `${field}[${index + 1}]`);
      if (found) return found;
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      const found = location(item, field ? `${field}.${key}` : key);
      if (found) return found;
    }
  }
}

function screen(report: unknown, root: "" | "read" | "readResult" | "readStep" | "answerChild" | "dispatch"): CredentialRefusal | undefined {
  const cls = scan(report);
  if (cls) return location(report, root) ?? { kind: "plan-credential-refusal", field: root || "plan", credential: root ? describe(cls) : "credential" };
}

export function refusedReportKind(refusal: CredentialRefusal) {
  switch (refusal.field.split(".", 1)[0]) {
    case "read": return "read";
    case "readResult": return "read-result";
    case "answerChild": return "answer-child";
    case "dispatch": return "dispatch";
    default: return "plan";
  }
}

export function planCredentialRefusal(report: TeamReport): CredentialRefusal | undefined {
  if (report.kind === "plan-credential-refusal" && refusedReportKind(report) === "plan") return report;
  if (report.kind === "plan") return screen(report, "");
}

export function readCredentialRefusal(report: TeamReport, assigned: boolean): CredentialRefusal | undefined {
  if (report.kind === "read") return screen(report, "read");
  if (assigned && (report.kind === "read-result" || report.kind === "findings")) return screen(report, "readResult");
  if (report.kind === "plan-credential-refusal") {
    const kind = refusedReportKind(report);
    if (kind === "read" || assigned && kind === "read-result") return report;
  }
}

export function missionCredentialRefusal(report: RecordedMissionReport): CredentialRefusal | undefined {
  if (report.kind === "plan-credential-refusal") return report;
  if (report.kind === "answer-child") return screen(report, "answerChild");
  if (report.kind === "dispatch") return screen(report, "dispatch");
}

export function screenMissionEnvelope(envelope: RecordedMissionReportEnvelope): RecordedMissionReportEnvelope {
  const refusal = missionCredentialRefusal(envelope.report);
  if (!refusal) return envelope;
  const { requestId, missionId, memberId, revision } = envelope;
  return { requestId, missionId, memberId, revision, report: refusal };
}

export function credentialReason(refusal: CredentialRefusal) {
  return `Remove credential-shaped text from ${refusal.field} (${refusal.credential}).`;
}

export function readStepRefusal(detail: unknown) {
  const refusal = screen(detail, "readStep");
  if (refusal) return credentialReason(refusal);
}

export type ReadStopReport = Extract<TeamReport, { kind: "blocked" | "question" }>;

export function refusedReadStop(report: TeamReport): ReadStopReport | undefined {
  if (report.kind !== "blocked" && report.kind !== "question") return;
  const reason = readStepRefusal(report);
  if (reason) return report.kind === "blocked" ? { kind: "blocked", summary: reason } : { kind: "question", question: reason, options: [] };
}

export function requestPlanRewrite(
  host: Pick<ConsumerHost, "block" | "event" | "prepareMember" | "save">,
  stored: Stored, member: TeamMember, refusal: CredentialRefusal,
) {
  const { run } = stored;
  delete member.report;
  if (run.credentialCorrections?.includes(run.revision)) {
    host.block(stored, new TeamError(409, "plan-credentials", "The plan was returned once for a rewrite and still contained credential-shaped text."));
    return;
  }
  run.credentialCorrections = [...(run.credentialCorrections ?? []), run.revision];
  host.event(stored, "The host returned the plan to the project manager to remove credential-shaped text.");
  const message = `Rewrite the plan. The host flagged ${refusal.field} (${refusal.credential}). Describe credential-shaped test data in words and build it at run time.`;
  host.prepareMember(stored, "project-manager", undefined, plannerCorrectionFeedback(run, message));
  host.save(stored);
}
