import { randomUUID } from "node:crypto";
import type { HaltEpochsRecoveryHold, HaltEpochsV2 } from "./record.js";
import type { HaltTarget } from "./rules.js";

export type HaltEpochAdvanceEvent = {
  target: HaltTarget;
  action: "halt-engage" | "halt-release";
  epochs: HaltEpochsV2;
  fromGeneration: number;
};

export function mergeRecoveryHolds(
  existing: readonly HaltEpochsRecoveryHold[] | undefined,
  incoming: readonly HaltEpochsRecoveryHold[] | undefined,
): HaltEpochsRecoveryHold[] {
  const map = new Map<string, HaltEpochsRecoveryHold>();
  const add = (hold: HaltEpochsRecoveryHold) => {
    const key = `${hold.kind}:${hold.scopeId}`;
    const prior = map.get(key);
    if (!prior) {
      map.set(key, { ...hold });
      return;
    }
    map.set(key, {
      ...prior,
      sealedGeneration: Math.min(prior.sealedGeneration, hold.sealedGeneration),
      ledgerGeneration: Math.max(prior.ledgerGeneration, hold.ledgerGeneration),
      detectedAt: prior.detectedAt <= hold.detectedAt ? prior.detectedAt : hold.detectedAt,
    });
  };
  for (const hold of existing ?? []) add(hold);
  for (const hold of incoming ?? []) add(hold);
  return [...map.values()].sort((a, b) => `${a.kind}:${a.scopeId}`.localeCompare(`${b.kind}:${b.scopeId}`));
}

export function mergeLastKnownEpochs(
  lastKnown: HaltEpochsV2 | undefined,
  epochs: HaltEpochsV2,
  replaceRecovery = false,
): HaltEpochsV2 {
  if (!lastKnown) return structuredClone(epochs);
  const mergedProjects = { ...lastKnown.projects, ...epochs.projects };
  const mergedProjectGens: Record<string, number> = { ...lastKnown.projectGens };
  for (const [id, gen] of Object.entries(epochs.projectGens)) {
    mergedProjectGens[id] = Math.max(mergedProjectGens[id] ?? 1, gen);
  }
  const recoveryRequired = replaceRecovery
    ? (epochs.recoveryRequired ? epochs.recoveryRequired.map(entry => ({ ...entry })) : [])
    : mergeRecoveryHolds(lastKnown.recoveryRequired, epochs.recoveryRequired);
  return {
    version: 2,
    revision: Math.max(lastKnown.revision, epochs.revision),
    ...(epochs.chainRef ? { chainRef: epochs.chainRef } : lastKnown.chainRef ? { chainRef: lastKnown.chainRef } : {}),
    host: epochs.hostGen >= lastKnown.hostGen ? epochs.host : lastKnown.host,
    hostGen: Math.max(lastKnown.hostGen, epochs.hostGen),
    projects: mergedProjects,
    projectGens: mergedProjectGens,
    ...(recoveryRequired.length > 0 ? { recoveryRequired } : {}),
  };
}

export function computeNextHaltEpochs(input: {
  readable?: HaltEpochsV2;
  missingUnloaded: boolean;
  lastKnown?: HaltEpochsV2;
  target: HaltTarget;
  allowEmergencyFromUnreadable: boolean;
  floor?: { hostGen: number; projectGens: Record<string, number> };
  pendingRecoveryHolds?: readonly HaltEpochsRecoveryHold[];
}): { epochs: HaltEpochsV2; fromGeneration: number } | undefined {
  let base: HaltEpochsV2;
  if (input.readable) {
    base = structuredClone(input.readable);
  } else if (input.missingUnloaded) {
    base = { version: 2, revision: 0, host: randomUUID(), hostGen: 1, projects: {}, projectGens: {} };
  } else if (input.allowEmergencyFromUnreadable) {
    const remembered = input.lastKnown;
    base = {
      version: 2,
      revision: remembered?.revision ?? 0,
      ...(remembered?.chainRef ? { chainRef: remembered.chainRef } : {}),
      host: remembered?.host || randomUUID(),
      hostGen: Math.max(1, remembered?.hostGen ?? 1, input.floor?.hostGen ?? 1),
      projects: { ...(remembered?.projects ?? {}) },
      projectGens: { ...(remembered?.projectGens ?? {}) },
      ...(remembered?.recoveryRequired?.length ? { recoveryRequired: remembered.recoveryRequired.map(entry => ({ ...entry })) } : {}),
    };
  } else {
    return undefined;
  }

  if (input.floor) {
    base.hostGen = Math.max(base.hostGen, input.floor.hostGen);
    for (const [projectId, gen] of Object.entries(input.floor.projectGens)) {
      base.projectGens[projectId] = Math.max(base.projectGens[projectId] ?? 1, gen);
    }
  }

  const recoveryRequired = mergeRecoveryHolds(
    mergeRecoveryHolds(base.recoveryRequired, input.lastKnown?.recoveryRequired),
    input.pendingRecoveryHolds,
  );
  const revision = base.revision + 1;
  const fromGeneration = input.target.scope === "host"
    ? base.hostGen
    : (base.projectGens[input.target.projectId] ?? 1);
  const next: HaltEpochsV2 = input.target.scope === "host"
    ? {
        ...base,
        version: 2,
        revision,
        host: randomUUID(),
        hostGen: base.hostGen + 1,
        projects: { ...base.projects },
        projectGens: { ...base.projectGens },
        ...(recoveryRequired.length > 0 ? { recoveryRequired } : {}),
      }
    : {
        ...base,
        version: 2,
        revision,
        projects: { ...base.projects, [input.target.projectId]: randomUUID() },
        projectGens: { ...base.projectGens, [input.target.projectId]: fromGeneration + 1 },
        ...(recoveryRequired.length > 0 ? { recoveryRequired } : {}),
      };
  if (recoveryRequired.length === 0) delete next.recoveryRequired;
  return { epochs: next, fromGeneration };
}
