import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./evidence/crypto.js";
import { METRIC_NAME_RE, OBJECTIVE_LIMITS } from "./objective-types.js";
import { ownedPathSchema } from "./schema-primitives.js";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const calibration = z.strictObject({
  baseline: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  teamIds: z.tuple([z.uuid(), z.uuid()]).refine(([first, second]) => first !== second),
  frozenAt: z.iso.datetime(),
  tolerance: z.number().nonnegative(),
  deterministic: z.boolean(),
}).refine(value => value.tolerance > 0 || value.deterministic, "Only a deterministic metric can use zero tolerance.");

export const relayProfileFields = z.strictObject({
  command: digest,
  name: z.string().regex(METRIC_NAME_RE),
  unit: z.string().regex(/^[A-Za-z0-9%/_.-]{1,16}$/),
  evaluator: ownedPathSchema,
  inputs: z.array(ownedPathSchema).min(1).max(OBJECTIVE_LIMITS.pinnedPaths - 1),
  pinDigest: digest,
  environmentDigest: digest,
});

const profile = relayProfileFields.extend({
  calibration,
  heldOutApproval: digest.optional(),
}).refine(value => new Set([value.evaluator, ...value.inputs]).size === value.inputs.length + 1,
  "Name each protected evaluator or input file once.");

export const optimizationRelaySchema = z.strictObject({
  mode: z.enum(["off", "shadow", "auto"]),
  profile: profile.optional(),
});
export type OptimizationRelay = z.infer<typeof optimizationRelaySchema>;
export type RelayProfile = z.infer<typeof profile>;

export function relayProfileDigest(value: RelayProfile): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
