import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./evidence/crypto.js";
import { isOwnedPathSegmentSafe, isScopedPath } from "./schema-primitives.js";

const boundedText = (limit: number) => z.string().max(limit).regex(/\S/).refine(value => !value.includes("\0"));
export const swarmTextSchema = boundedText(256);
const command = boundedText(1024);
const metric = boundedText(64);
export const gitObjectIdSchema = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i);
export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/i);
const instant = z.iso.datetime({ offset: true }).refine(value => value.length <= 256);
const safePath = boundedText(1024).refine(value => !value.split("/").some(part => part.toLowerCase() === ".git"));
const file = safePath.refine(isOwnedPathSegmentSafe);
const unique = (values: readonly string[]) => new Set(values).size === values.length;
const paths = z.array(safePath.refine(isScopedPath)).refine(unique).readonly();
const pin = z.strictObject({
  path: file,
  blob: gitObjectIdSchema,
  mode: z.string().regex(/^100(?:644|755)$/),
}).readonly();
const pins = z.array(pin).min(1).refine(files => unique(files.map(f => f.path))).readonly();

const payloadSchema = z.strictObject({
  version: z.literal(1),
  manifestId: z.uuid(),
  runId: swarmTextSchema,
  assignmentId: swarmTextSchema,
  createdAt: instant,
  sourceCommit: gitObjectIdSchema,
  resultCommit: gitObjectIdSchema,
  resultTree: gitObjectIdSchema,
  parentManifestId: z.uuid().optional(),
  legIndex: z.int().nonnegative(),
  allowedPaths: paths,
  changedPaths: z.array(file).refine(unique).readonly(),
  oracle: z.strictObject({
    command,
    pinnedFiles: pins,
    environmentDigest: sha256Schema,
  }).readonly(),
  verification: z.strictObject({
    receiptId: swarmTextSchema,
    status: z.enum(["passed", "failed"]),
    exitCode: z.int(),
    durationMs: z.number().nonnegative(),
    metrics: z.record(metric, z.number()).readonly(),
    verifiedAt: instant,
    reviewStatus: z.enum(["passed", "failed", "skipped"]).optional(),
  }).readonly(),
  provenance: z.strictObject({
    authorProvider: swarmTextSchema,
    authorModel: swarmTextSchema,
    authorFamily: swarmTextSchema.optional(),
    reviewerFamilies: z.array(swarmTextSchema).readonly(),
    reviewedHead: gitObjectIdSchema.optional(),
  }).readonly(),
  authorityDigest: sha256Schema,
});

export const manifestExpectationSchema = z.strictObject({
  authorityDigest: sha256Schema,
  oracleCommand: command,
  expectedPins: pins,
  expectedEnvironmentDigest: sha256Schema,
  allowedPaths: paths,
  requireCrossFamilyReview: z.boolean().optional(),
});
export type ManifestExpectation = z.infer<typeof manifestExpectationSchema>;
export const objectiveSchema = z.strictObject({ metric, direction: z.enum(["minimize", "maximize"]) });
export type SwarmObjective = z.infer<typeof objectiveSchema>;
export type ArtifactManifestInput = z.infer<typeof payloadSchema>;

function digestOf(payload: ArtifactManifestInput): string {
  const json = JSON.parse(JSON.stringify(payload));
  return createHash("sha256").update(canonicalJson(json)).digest("hex");
}

export const artifactManifestSchema = payloadSchema.extend({ digest: sha256Schema })
  .refine(({ digest, ...payload }) => digest === digestOf(payload), "Manifest digest mismatch").readonly();
export type ArtifactManifest = z.infer<typeof artifactManifestSchema>;

export function createArtifactManifest(input: ArtifactManifestInput): ArtifactManifest {
  const payload = payloadSchema.parse(input);
  return Object.freeze({ ...payload, digest: digestOf(payload) });
}

type Rejection = "digest-mismatch" | "authority-drift" | "oracle-mismatch" | "pin-drift" | "env-drift"
  | "scope-violation" | "unverified" | "same-family-review";
export type ManifestVerdict = { ok: true } | { ok: false; code: Rejection; message: string };

export function pathCovered(path: string, scope: readonly string[]): boolean {
  return scope.some(prefix => prefix === "." || path === prefix || path.startsWith(`${prefix}/`));
}

function scopeIntact(manifest: ArtifactManifest): boolean {
  const pinned = manifest.oracle.pinnedFiles.map(f => f.path);
  return manifest.changedPaths.every(path => pathCovered(path, manifest.allowedPaths)
    && !pathCovered(path, pinned) && !pinned.some(file => file.startsWith(`${path}/`)));
}

function passed(manifest: ArtifactManifest): boolean {
  return manifest.verification.status === "passed" && manifest.verification.exitCode === 0 && manifest.verification.reviewStatus !== "failed";
}

export function verifyArtifactManifest(input: unknown, expected: ManifestExpectation): ManifestVerdict {
  const parsed = artifactManifestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "digest-mismatch", message: "The manifest is malformed or its digest changed." };
  const m = parsed.data;
  if (m.authorityDigest !== expected.authorityDigest) {
    return { ok: false, code: "authority-drift", message: "The authority has changed." };
  }
  if (m.oracle.command !== expected.oracleCommand) {
    return { ok: false, code: "oracle-mismatch", message: "The manifest names a different oracle command." };
  }
  const actual = m.oracle.pinnedFiles;
  const matches = actual.length === expected.expectedPins.length && actual.every(pin =>
    expected.expectedPins.some(p => p.path === pin.path && p.blob === pin.blob && p.mode === pin.mode));
  if (!matches) return { ok: false, code: "pin-drift", message: "The oracle files or modes differ." };
  if (m.oracle.environmentDigest !== expected.expectedEnvironmentDigest) {
    return { ok: false, code: "env-drift", message: "The oracle environment differs." };
  }
  if (m.allowedPaths.length !== expected.allowedPaths.length || !m.allowedPaths.every(path => expected.allowedPaths.includes(path))
    || !scopeIntact(m)) {
    return { ok: false, code: "scope-violation", message: "The assignment scope differs or a change crosses it." };
  }
  if (!passed(m)) return { ok: false, code: "unverified", message: "The manifest reports no passing result." };
  if (expected.requireCrossFamilyReview) {
    const { authorFamily, reviewerFamilies, reviewedHead } = m.provenance;
    const author = authorFamily?.trim().toLowerCase();
    if (!author || reviewedHead !== m.resultCommit || !reviewerFamilies.some(f => f.trim().toLowerCase() !== author)) {
      return { ok: false, code: "same-family-review", message: "Another family must review this result commit." };
    }
  }
  return { ok: true };
}

function rank(m: ArtifactManifest, metric: string): number {
  if (!artifactManifestSchema.safeParse(m).success || !passed(m) || !scopeIntact(m)) return 2;
  return Object.hasOwn(m.verification.metrics, metric) ? 0 : 1;
}

const order = (a: string | number, b: string | number) => a < b ? -1 : a > b ? 1 : 0;

export function compareManifests(a: ArtifactManifest, b: ArtifactManifest, objective: SwarmObjective): number {
  const rankA = rank(a, objective.metric);
  const rankB = rank(b, objective.metric);
  if (rankA !== rankB) return order(rankA, rankB);
  const left = a.verification.metrics[objective.metric];
  const right = b.verification.metrics[objective.metric];
  if (rankA === 0 && left !== right) {
    return objective.direction === "minimize" ? order(left, right) : order(right, left);
  }
  return order(a.legIndex, b.legIndex) || order(a.verification.durationMs, b.verification.durationMs)
    || order(a.manifestId, b.manifestId) || order(a.digest, b.digest);
}

export function nextRelayTarget(bestScore: number, objective: SwarmObjective, stepFraction: number): number {
  if (!Number.isFinite(bestScore) || !(stepFraction > 0 && stepFraction <= 1)) throw new RangeError("Invalid relay step");
  const magnitude = Math.abs(bestScore) || 1;
  const step = Math.max(Number.MIN_VALUE, magnitude * Math.max(Number.EPSILON, stepFraction));
  const target = objective.direction === "minimize" ? bestScore - step : bestScore + step;
  return Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, target));
}
