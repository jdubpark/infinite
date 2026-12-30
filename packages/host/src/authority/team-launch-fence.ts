import type { EffectPermit } from "./effect-gate.js";
import type { EntryDigest } from "../evidence/entry-reads.js";
import type { ProjectContexts } from "../project-context.js";
import type { PendingLaunch } from "../sprites/launch-store.js";
import type { TeamContextSnapshot } from "../team-prompts.js";
import type { TeamCommand, TeamMember } from "../team-types.js";
import type { Stored } from "../teams.js";
import { writeLaunchContext } from "../team-launch-context.js";
import {
  acquireAndVerifyLaunchSink,
  persistSessionProvenanceToLedger,
  prepareProvenanceFromPlan,
  prepareSessionProvenance,
  type PreparedSessionProvenance,
  type SessionAuthorityDeps,
} from "./session-provenance.js";

export async function writeFencedLaunchContext(
  authority: SessionAuthorityDeps | undefined,
  projectContexts: ProjectContexts,
  stored: Stored,
  member: TeamMember,
  context: object & { entries?: EntryDigest },
  snapshot: TeamContextSnapshot | undefined,
  prefix: TeamCommand | undefined,
  sharedRead: boolean,
  existingPrepared?: PreparedSessionProvenance,
): Promise<{ bytes: number; prepared?: PreparedSessionProvenance }> {
  if (!authority) {
    const bytes = await writeLaunchContext(stored, member, context, snapshot, prefix, sharedRead);
    return { bytes };
  }
  const prepared = existingPrepared ?? prepareSessionProvenance({
    authority,
    projectContexts,
    projectId: stored.run.projectId,
    automatic: true,
    kind: "team-member-launch",
  }).prepared;
  const permit = await acquireAndVerifyLaunchSink(authority, prepared);
  try {
    persistSessionProvenanceToLedger(authority, "team-run", stored.run.id, prepared.persisted, { allowCreate: false });
    if (stored.run.missionId) {
      persistSessionProvenanceToLedger(authority, "mission", stored.run.missionId, prepared.persisted, { allowCreate: false });
    }
    const bytes = await writeLaunchContext(stored, member, context, snapshot, prefix, sharedRead);
    return { bytes, prepared };
  } finally {
    permit.release();
  }
}

export async function acquireSpriteDispatchPermit(
  authority: SessionAuthorityDeps | undefined,
  op: PendingLaunch,
  projectId: string | undefined,
): Promise<EffectPermit | undefined> {
  if (!authority) return undefined;
  const resolvedProjectId = projectId ?? op.spec.env.INFINITE_PROJECT_ID ?? "";
  if (!resolvedProjectId) return undefined;
  const prepared = prepareProvenanceFromPlan(authority, {
    projectId: resolvedProjectId,
    automatic: true,
    kind: "team-member-launch",
    authorityStamp: op.authorityStamp,
    provenance: op.provenance,
  });
  return await acquireAndVerifyLaunchSink(authority, prepared);
}
