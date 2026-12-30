import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { HaltService } from "../halt/service.js";
import { slackAudienceIdentity } from "../intake-audience.js";
import type { PermissionDelegationService } from "../permission-delegation.js";
import type { ProjectContexts } from "../project-context.js";
import type { ProjectGroupService } from "../project-groups.js";
import type { RepoEnrollmentService } from "../repo-enrollment.js";
import type { Config } from "../types.js";
import type { AuthorityEpochsStore, DesiredConfigScope } from "./epochs-store.js";
import {
  isValidAuthorityStamp,
  normalizeGenerationFloor,
  scopeKeyString,
  sha256Canonical,
  sha256Utf8,
  type AuthorityStamp,
  type ScopeKey,
  type ScopeRecord,
  type StampCheckResult,
  type VerifyStampOptions,
} from "./types.js";

export interface AuthorityDeviceAuthSource {
  isHealthy(): boolean;
  refreshIfChanged(): boolean;
  listActive(): ReadonlyArray<{ id: string; role: string; hash?: string; publicKey?: string }>;
}

function deviceAuthBindingDigest(device: { id: string; role: string; hash?: string; publicKey?: string }): string {
  if (!device.publicKey) {
    return sha256Canonical({ id: device.id, role: device.role, hash: device.hash });
  }
  return sha256Canonical({
    id: device.id,
    role: device.role,
    ...(device.hash ? { hash: device.hash } : {}),
    publicKey: device.publicKey,
  });
}

export interface ScopeResolverDeps {
  config: Pick<Config, "stateDir" | "projects" | "tokens" | "devices" | "intake" | "mcp">;
  deviceAuth?: AuthorityDeviceAuthSource;
  halt: HaltService;
  enrollment?: RepoEnrollmentService;
  delegation?: PermissionDelegationService;
  projectContexts?: ProjectContexts;
  groups?: Pick<ProjectGroupService, "get" | "list" | "ownerMoveMark">;
  audienceGuard?: {
    workspacesAllowed(): boolean;
    workspaceBindings?(): Map<string, unknown>;
  };
  epochsStore: AuthorityEpochsStore;
  nowIso: () => string;
  isRollbackLatched?: (scope: ScopeKey) => boolean;
  latchedScopeKeys?: () => ReadonlySet<string>;
  onDomainRecovered?: (domain: "halt" | "enrollment" | "delegation" | "epochs" | "context-self" | "context-links", scopeId?: string) => boolean;
  onConfigTransition?: (record: ScopeRecord, fromGeneration: number, action: "init" | "grant" | "config-drift" | "revoke") => void;
}

export type ResolveLiveScopeResult =
  | { ok: true; record: ScopeRecord; recovered?: boolean }
  | { ok: false; code: "authority-unavailable" | "authority-rollback-detected"; reason: string };

export function computeDesiredConfigScopes(
  deps: Pick<ScopeResolverDeps, "config" | "audienceGuard" | "deviceAuth">,
): { ok: true; desired: DesiredConfigScope[] } | { ok: false } {
  const desired: DesiredConfigScope[] = [];
  if (deps.config.intake?.slack) {
    const identity = slackAudienceIdentity(deps.config);
    let workspacesOk = true;
    if (deps.audienceGuard) {
      try { workspacesOk = deps.audienceGuard.workspacesAllowed(); }
      catch { return { ok: false }; }
    }
    if (identity && workspacesOk) {
      desired.push({
        kind: "audience-slack",
        scopeId: "slack",
        bindingDigest: sha256Canonical({ identity }),
      });
    }
  }
  for (const connector of deps.config.mcp?.connectors ?? []) {
    desired.push({
      kind: "connector",
      scopeId: connector.id,
      bindingDigest: sha256Canonical({
        id: connector.id,
        projectIds: [...connector.projectIds].sort(),
      }),
    });
  }
  if (deps.deviceAuth) {
    if (!deps.deviceAuth.refreshIfChanged() || !deps.deviceAuth.isHealthy()) return { ok: false };
    for (const device of deps.deviceAuth.listActive()) {
      desired.push({
        kind: "device-auth",
        scopeId: device.id,
        bindingDigest: deviceAuthBindingDigest(device),
      });
    }
  } else {
    const seen = new Set<string>();
    for (const device of deps.config.tokens) {
      seen.add(device.id);
      desired.push({
        kind: "device-auth",
        scopeId: device.id,
        bindingDigest: deviceAuthBindingDigest(device),
      });
    }
    for (const device of deps.config.devices ?? []) {
      if (seen.has(device.id)) continue;
      desired.push({
        kind: "device-auth",
        scopeId: device.id,
        bindingDigest: deviceAuthBindingDigest(device),
      });
    }
  }
  return { ok: true, desired };
}

export function collectAuthoritativeSealedScopes(deps: ScopeResolverDeps): Map<string, ScopeRecord> {
  const found = new Map<string, ScopeRecord>();
  const at = deps.nowIso();

  const haltState = deps.halt.currentEpochs();
  if (haltState.readable) {
    const { epochs } = haltState;
    const hostRec: ScopeRecord = {
      kind: "host-halt",
      scopeId: "host",
      generation: epochs.hostGen,
      retiredThrough: Math.max(0, epochs.hostGen - 1),
      active: true,
      bindingDigest: sha256Canonical({ host: epochs.host }),
      updatedAt: at,
    };
    found.set(scopeKeyString(hostRec), hostRec);
    const projectIds = new Set<string>([...Object.keys(epochs.projects), ...Object.keys(epochs.projectGens)]);
    for (const projectId of projectIds) {
      const generation = epochs.projectGens[projectId] ?? 1;
      const uuid = epochs.projects[projectId] ?? "";
      const rec: ScopeRecord = {
        kind: "project-halt",
        scopeId: projectId,
        generation,
        retiredThrough: Math.max(0, generation - 1),
        active: true,
        bindingDigest: sha256Canonical({ projectId, uuid }),
        updatedAt: at,
      };
      found.set(scopeKeyString(rec), rec);
    }
  }

  const delegationStates = deps.delegation?.allScopeStates();
  if (delegationStates) {
    for (const item of delegationStates) {
      const rec: ScopeRecord = {
        kind: "delegation",
        scopeId: item.projectId,
        generation: item.generation,
        retiredThrough: item.retiredThrough,
        active: item.active,
        bindingDigest: item.bindingDigest,
        updatedAt: at,
      };
      found.set(scopeKeyString(rec), rec);
    }
  }

  const enrollmentStates = deps.enrollment?.rawSealedScopeStates();
  if (enrollmentStates) {
    for (const item of enrollmentStates) {
      const moveMark = deps.groups?.ownerMoveMark(item.projectId) ?? "";
      const rec: ScopeRecord = {
        kind: "enrollment",
        scopeId: item.projectId,
        generation: item.generation,
        retiredThrough: item.retiredThrough,
        active: item.active,
        bindingDigest: sha256Canonical({
          projectId: item.projectId,
          pathDigest: item.pathDigest,
          moveMark,
          revision: item.revision,
        }),
        updatedAt: at,
      };
      found.set(scopeKeyString(rec), rec);
    }
  }

  if (deps.projectContexts) {
    const projectIds = new Set<string>(deps.config.projects.map(project => project.id));
    for (const dirName of ["contexts", "context-links"]) {
      const dir = join(deps.config.stateDir, dirName);
      if (!existsSync(dir)) continue;
      try {
        for (const file of readdirSync(dir)) {
          if (file.endsWith(".sealed")) projectIds.add(file.slice(0, -7));
        }
      } catch {}
    }
    for (const projectId of projectIds) {
      const ctx = deps.projectContexts.contextScopeState(projectId);
      if (ctx) {
        const rec: ScopeRecord = { kind: "context-self", scopeId: projectId, ...ctx, updatedAt: at };
        found.set(scopeKeyString(rec), rec);
      }
      const graph = deps.projectContexts.graphScopeState(projectId);
      if (graph) {
        const rec: ScopeRecord = { kind: "context-graph", scopeId: projectId, ...graph, updatedAt: at };
        found.set(scopeKeyString(rec), rec);
      }
    }
    for (const link of deps.projectContexts.listKnownLinkScopes()) {
      const rec: ScopeRecord = {
        kind: "context-link",
        scopeId: `${link.sourceId}->${link.targetId}`,
        ...link.state,
        updatedAt: at,
      };
      found.set(scopeKeyString(rec), rec);
    }
  }

  if (deps.epochsStore.isReadable()) {
    for (const entry of deps.epochsStore.all()) {
      found.set(scopeKeyString(entry), entry);
    }
  }

  return found;
}

function checkWorkspaceBindingsReadable(deps: Pick<ScopeResolverDeps, "config" | "audienceGuard">): boolean {
  if (!deps.config.intake?.slack || !deps.audienceGuard?.workspaceBindings) return true;
  try {
    deps.audienceGuard.workspaceBindings();
    return true;
  } catch {
    return false;
  }
}

export function isScopeSourceReadable(deps: ScopeResolverDeps, scope: ScopeKey): boolean {
  if (scope.kind === "host-halt" || scope.kind === "project-halt") return deps.halt.currentEpochs().readable;
  if (scope.kind === "audience-slack" || scope.kind === "connector" || scope.kind === "device-auth") return deps.epochsStore.isReadable();
  if (scope.kind === "enrollment") return deps.enrollment ? deps.enrollment.verifyReadableOnDisk() : true;
  if (scope.kind === "delegation") return deps.delegation ? deps.delegation.verifyReadableOnDisk() : true;
  if (scope.kind === "context-self") return deps.projectContexts ? deps.projectContexts.isContextFileReadable(scope.scopeId) : true;
  if (scope.kind === "context-graph") return deps.projectContexts ? deps.projectContexts.isLinksFileReadable(scope.scopeId) : true;
  if (scope.kind === "context-link") {
    const arrow = scope.scopeId.indexOf("->");
    if (arrow <= 0 || !deps.projectContexts) return true;
    return deps.projectContexts.isLinksFileReadable(scope.scopeId.slice(0, arrow));
  }
  return true;
}

function syncObservedConfigScope(
  deps: ScopeResolverDeps,
  kind: "audience-slack" | "connector" | "device-auth",
  scopeId: string,
  liveDigest: string | undefined,
  at: string,
): ResolveLiveScopeResult {
  const stored = deps.epochsStore.get(kind, scopeId);
  const scope: ScopeKey = { kind, scopeId };
  const latched = deps.isRollbackLatched?.(scope) === true;

  if (liveDigest === undefined) {
    if (stored?.active && !latched) {
      const retired = deps.epochsStore.retireScope(kind, scopeId, at);
      if (!retired.ok) {
        return { ok: false, code: "authority-unavailable", reason: "Authority epochs file could not be persisted." };
      }
      if (retired.transition) {
        deps.onConfigTransition?.(retired.transition.record, retired.transition.fromGeneration, "revoke");
        return { ok: true, record: retired.transition.record };
      }
    }
    const latest = deps.epochsStore.get(kind, scopeId);
    const norm = normalizeGenerationFloor(latest?.generation, 1, false, latest?.retiredThrough);
    return {
      ok: true,
      record: {
        kind,
        scopeId,
        generation: norm.generation,
        retiredThrough: norm.retiredThrough,
        active: false,
        bindingDigest: latest?.bindingDigest ?? sha256Canonical({ kind, scopeId, active: false }),
        updatedAt: latest?.updatedAt ?? at,
      },
    };
  }

  if (stored && (!stored.active || stored.bindingDigest !== liveDigest) && !latched) {
    const desired = computeDesiredConfigScopes({ config: deps.config, audienceGuard: deps.audienceGuard });
    if (!desired.ok) {
      return { ok: false, code: "authority-unavailable", reason: "Live configuration scope could not be evaluated." };
    }
    const skipKeys = deps.latchedScopeKeys?.();
    const reconciled = deps.epochsStore.reconcile(
      desired.desired.filter(item => !deps.isRollbackLatched?.(item)),
      at,
      [kind],
      skipKeys,
    );
    if (!reconciled.ok) {
      return { ok: false, code: "authority-unavailable", reason: "Authority epochs file could not be persisted." };
    }
    for (const transition of reconciled.transitions) {
      deps.onConfigTransition?.(
        transition.record,
        transition.fromGeneration,
        transition.action === "init" || transition.action === "grant" || transition.action === "revoke"
          ? transition.action
          : "config-drift",
      );
    }
    const updated = deps.epochsStore.get(kind, scopeId);
    if (updated) return { ok: true, record: updated };
  }

  if (!stored) {
    const norm = normalizeGenerationFloor(undefined, 1, true, 0);
    return {
      ok: true,
      record: {
        kind,
        scopeId,
        generation: norm.generation,
        retiredThrough: norm.retiredThrough,
        active: true,
        bindingDigest: liveDigest,
        updatedAt: at,
      },
    };
  }
  return {
    ok: true,
    record: {
      ...stored,
      active: stored.active && stored.bindingDigest === liveDigest,
      bindingDigest: liveDigest,
    },
  };
}

export function resolveLiveScope(deps: ScopeResolverDeps, scope: ScopeKey): ResolveLiveScopeResult {
  const key = scopeKeyString(scope);
  const at = deps.nowIso();

  if (scope.kind === "host-halt") {
    if (scope.scopeId !== "host") {
      return { ok: false, code: "authority-unavailable", reason: "Invalid host halt scope identifier." };
    }
    const state = deps.halt.currentEpochs();
    if (!state.readable) {
      return { ok: false, code: "authority-unavailable", reason: "Halt epochs could not be read." };
    }
    if (state.recovered && deps.onDomainRecovered) {
      if (!deps.onDomainRecovered("halt")) {
        return { ok: false, code: "authority-unavailable", reason: "Authority ledger unavailable to verify recovered halt state." };
      }
      if (deps.isRollbackLatched?.(scope)) {
        return { ok: false, code: "authority-rollback-detected", reason: `Scope ${key} rolled back on disk.` };
      }
    }
    const norm = normalizeGenerationFloor(state.epochs.hostGen, 1, true, state.epochs.hostGen - 1);
    return {
      ok: true,
      ...(state.recovered ? { recovered: true } : {}),
      record: {
        kind: "host-halt",
        scopeId: "host",
        generation: norm.generation,
        retiredThrough: norm.retiredThrough,
        active: true,
        bindingDigest: sha256Canonical({ host: state.epochs.host }),
        updatedAt: at,
      },
    };
  }

  if (scope.kind === "project-halt") {
    const state = deps.halt.currentEpochs();
    if (!state.readable) {
      return { ok: false, code: "authority-unavailable", reason: "Halt epochs could not be read." };
    }
    if (state.recovered && deps.onDomainRecovered) {
      if (!deps.onDomainRecovered("halt")) {
        return { ok: false, code: "authority-unavailable", reason: "Authority ledger unavailable to verify recovered halt state." };
      }
      if (deps.isRollbackLatched?.(scope)) {
        return { ok: false, code: "authority-rollback-detected", reason: `Scope ${key} rolled back on disk.` };
      }
    }
    const norm = normalizeGenerationFloor(state.epochs.projectGens[scope.scopeId], 1, true, (state.epochs.projectGens[scope.scopeId] ?? 1) - 1);
    const uuid = state.epochs.projects[scope.scopeId] ?? "";
    return {
      ok: true,
      ...(state.recovered ? { recovered: true } : {}),
      record: {
        kind: "project-halt",
        scopeId: scope.scopeId,
        generation: norm.generation,
        retiredThrough: norm.retiredThrough,
        active: true,
        bindingDigest: sha256Canonical({ projectId: scope.scopeId, uuid }),
        updatedAt: at,
      },
    };
  }

  if (scope.kind === "enrollment") {
    if (deps.enrollment) {
      const disk = deps.enrollment.checkDisk();
      if (!disk.ok) {
        return { ok: false, code: "authority-unavailable", reason: "Repository enrollment storage could not be read." };
      }
      if (disk.recovered && deps.onDomainRecovered) {
        if (!deps.onDomainRecovered("enrollment")) {
          return { ok: false, code: "authority-unavailable", reason: "Authority ledger unavailable to verify recovered enrollment state." };
        }
        if (deps.isRollbackLatched?.(scope)) {
          return { ok: false, code: "authority-rollback-detected", reason: `Scope ${key} rolled back on disk.` };
        }
      }
      const state = deps.enrollment.scopeState(scope.scopeId);
      if (!state) {
        const norm = normalizeGenerationFloor(undefined, 1, false, 1);
        return {
          ok: true,
          ...(disk.recovered ? { recovered: true } : {}),
          record: {
            kind: "enrollment",
            scopeId: scope.scopeId,
            generation: norm.generation,
            retiredThrough: norm.retiredThrough,
            active: false,
            bindingDigest: sha256Canonical({ projectId: scope.scopeId, active: false }),
            updatedAt: at,
          },
        };
      }
      const moveMark = deps.groups?.ownerMoveMark(scope.scopeId) ?? "";
      return {
        ok: true,
        ...(disk.recovered ? { recovered: true } : {}),
        record: {
          kind: "enrollment",
          scopeId: scope.scopeId,
          generation: state.generation,
          retiredThrough: state.retiredThrough,
          active: state.active,
          bindingDigest: sha256Canonical({
            projectId: scope.scopeId,
            pathDigest: state.pathDigest,
            moveMark,
            revision: state.revision,
          }),
          updatedAt: at,
        },
      };
    }
    const project = deps.config.projects.find(item => item.id === scope.scopeId);
    if (!project) {
      const norm = normalizeGenerationFloor(undefined, 1, false, 1);
      return {
        ok: true,
        record: {
          kind: "enrollment",
          scopeId: scope.scopeId,
          generation: norm.generation,
          retiredThrough: norm.retiredThrough,
          active: false,
          bindingDigest: sha256Canonical({ projectId: scope.scopeId, active: false }),
          updatedAt: at,
        },
      };
    }
    let resolvedPath: string;
    try { resolvedPath = realpathSync(project.path); }
    catch { return { ok: false, code: "authority-unavailable", reason: "Project path could not be resolved." }; }
    const moveMark = deps.groups?.ownerMoveMark(scope.scopeId) ?? "";
    return {
      ok: true,
      record: {
        kind: "enrollment",
        scopeId: scope.scopeId,
        generation: 1,
        retiredThrough: 0,
        active: true,
        bindingDigest: sha256Canonical({
          projectId: scope.scopeId,
          pathDigest: sha256Utf8(resolvedPath),
          moveMark,
          revision: 0,
        }),
        updatedAt: at,
      },
    };
  }

  if (scope.kind === "delegation") {
    if (!deps.delegation) {
      return { ok: false, code: "authority-unavailable", reason: "Permission delegation service is unavailable." };
    }
    const disk = deps.delegation.checkDisk();
    if (!disk.ok) {
      return { ok: false, code: "authority-unavailable", reason: "Permission delegation state could not be read." };
    }
    if (disk.recovered && deps.onDomainRecovered) {
      if (!deps.onDomainRecovered("delegation")) {
        return { ok: false, code: "authority-unavailable", reason: "Authority ledger unavailable to verify recovered delegation state." };
      }
      if (deps.isRollbackLatched?.(scope)) {
        return { ok: false, code: "authority-rollback-detected", reason: `Scope ${key} rolled back on disk.` };
      }
    }
    const state = deps.delegation.scopeState(scope.scopeId);
    if (!state) {
      return { ok: false, code: "authority-unavailable", reason: "Permission delegation state could not be read." };
    }
    return {
      ok: true,
      ...(disk.recovered ? { recovered: true } : {}),
      record: {
        kind: "delegation",
        scopeId: scope.scopeId,
        generation: state.generation,
        retiredThrough: state.retiredThrough,
        active: state.active,
        bindingDigest: state.bindingDigest,
        updatedAt: at,
      },
    };
  }

  if (scope.kind === "context-self" || scope.kind === "context-graph" || scope.kind === "context-link") {
    if (!deps.projectContexts) {
      return { ok: false, code: "authority-unavailable", reason: "Project context service is unavailable." };
    }
    if (!checkWorkspaceBindingsReadable(deps)) {
      return { ok: false, code: "authority-unavailable", reason: "Workspace repository bindings could not be read." };
    }
    let state;
    let domain: "context-self" | "context-links";
    let domainScopeId: string;
    if (scope.kind === "context-self") {
      domain = "context-self";
      domainScopeId = scope.scopeId;
      state = deps.projectContexts.contextScopeState(scope.scopeId);
    } else if (scope.kind === "context-graph") {
      domain = "context-links";
      domainScopeId = scope.scopeId;
      state = deps.projectContexts.graphScopeState(scope.scopeId);
    } else {
      const arrow = scope.scopeId.indexOf("->");
      if (arrow <= 0 || arrow + 2 >= scope.scopeId.length) {
        return { ok: false, code: "authority-unavailable", reason: "Malformed context link scope identifier." };
      }
      domain = "context-links";
      domainScopeId = scope.scopeId.slice(0, arrow);
      state = deps.projectContexts.linkScopeState(
        domainScopeId,
        scope.scopeId.slice(arrow + 2),
      );
    }
    if (!state) {
      return { ok: false, code: "authority-unavailable", reason: `Project context state for ${key} could not be read.` };
    }
    if (state.recovered && deps.onDomainRecovered) {
      if (!deps.onDomainRecovered(domain, domainScopeId)) {
        return { ok: false, code: "authority-unavailable", reason: "Authority ledger unavailable to verify recovered context state." };
      }
      if (deps.isRollbackLatched?.(scope)) {
        return { ok: false, code: "authority-rollback-detected", reason: `Scope ${key} rolled back on disk.` };
      }
    }
    return {
      ok: true,
      ...(state.recovered ? { recovered: true } : {}),
      record: {
        kind: scope.kind,
        scopeId: scope.scopeId,
        generation: state.generation,
        retiredThrough: state.retiredThrough,
        active: state.active,
        bindingDigest: state.bindingDigest,
        updatedAt: at,
      },
    };
  }

  const disk = deps.epochsStore.checkDisk();
  if (!disk.ok) {
    return { ok: false, code: "authority-unavailable", reason: "Authority epochs file could not be read." };
  }
  if (disk.recovered && deps.onDomainRecovered) {
    if (!deps.onDomainRecovered("epochs")) {
      return { ok: false, code: "authority-unavailable", reason: "Authority ledger unavailable to verify recovered epochs state." };
    }
    if (deps.isRollbackLatched?.(scope)) {
      return { ok: false, code: "authority-rollback-detected", reason: `Scope ${key} rolled back on disk.` };
    }
  }

  const withRecovered = (res: ResolveLiveScopeResult): ResolveLiveScopeResult =>
    res.ok && disk.recovered ? { ...res, recovered: true } : res;

  if (scope.kind === "audience-slack") {
    if (!deps.config.intake?.slack) {
      return withRecovered(syncObservedConfigScope(deps, "audience-slack", "slack", undefined, at));
    }
    let workspacesOk = true;
    if (deps.audienceGuard) {
      try { workspacesOk = deps.audienceGuard.workspacesAllowed(); }
      catch { return { ok: false, code: "authority-unavailable", reason: "Slack workspace bindings could not be verified." }; }
    }
    const identity = slackAudienceIdentity(deps.config);
    const liveDigest = identity && workspacesOk ? sha256Canonical({ identity }) : undefined;
    return withRecovered(syncObservedConfigScope(deps, "audience-slack", "slack", liveDigest, at));
  }

  if (scope.kind === "connector") {
    const connector = deps.config.mcp?.connectors.find(item => item.id === scope.scopeId);
    const liveDigest = connector
      ? sha256Canonical({ id: connector.id, projectIds: [...connector.projectIds].sort() })
      : undefined;
    return withRecovered(syncObservedConfigScope(deps, "connector", scope.scopeId, liveDigest, at));
  }

  if (deps.deviceAuth) {
    if (!deps.deviceAuth.refreshIfChanged() || !deps.deviceAuth.isHealthy()) {
      return { ok: false, code: "authority-unavailable", reason: "Device registry failed integrity validation." };
    }
    const device = deps.deviceAuth.listActive().find(item => item.id === scope.scopeId);
    const liveDigest = device ? deviceAuthBindingDigest(device) : undefined;
    return withRecovered(syncObservedConfigScope(deps, "device-auth", scope.scopeId, liveDigest, at));
  }
  const device = deps.config.tokens.find(item => item.id === scope.scopeId)
    ?? deps.config.devices?.find(item => item.id === scope.scopeId);
  const liveDigest = device ? deviceAuthBindingDigest(device) : undefined;
  return withRecovered(syncObservedConfigScope(deps, "device-auth", scope.scopeId, liveDigest, at));
}

export function collectFailedScopesForStamp(
  stamp: AuthorityStamp,
  verdict: Extract<StampCheckResult, { ok: false }>,
  options: VerifyStampOptions,
  deps: {
    halt: HaltService;
    isRollbackLatched: (scope: ScopeKey) => boolean;
    resolveScope: (scope: ScopeKey) => { ok: true; record: ScopeRecord } | { ok: false };
  },
): ScopeKey[] {
  const failed = new Map<string, ScopeKey>();
  const add = (scope: ScopeKey | undefined) => {
    if (scope) failed.set(scopeKeyString(scope), scope);
  };
  add(verdict.scope);
  if (isValidAuthorityStamp(stamp)) {
    const hostState = deps.halt.currentEpochs();
    if (hostState.readable) {
      if (
        !options.ignoreHaltEpoch
        && (
          hostState.epochs.hostGen !== stamp.hostHaltGen
          || hostState.epochs.host !== stamp.hostHaltUuid
          || deps.isRollbackLatched({ kind: "host-halt", scopeId: "host" })
        )
      ) {
        add({ kind: "host-halt", scopeId: "host" });
      }
      const flags = deps.halt.haltFlags(
        stamp.scopes.filter(ref => ref.kind === "project-halt").map(ref => ref.scopeId),
      );
      if (!options.allowHalted && flags.readable) {
        if (flags.hostHalted) add({ kind: "host-halt", scopeId: "host" });
        if (flags.haltedProjectId) add({ kind: "project-halt", scopeId: flags.haltedProjectId });
      }
    }
    for (const ref of stamp.scopes) {
      if (options.ignoreHaltEpoch && ref.kind === "project-halt") continue;
      const resolved = deps.resolveScope({ kind: ref.kind, scopeId: ref.scopeId });
      if (
        !resolved.ok
        || !resolved.record.active
        || resolved.record.generation !== ref.generation
        || resolved.record.bindingDigest !== ref.bindingDigest
      ) {
        add({ kind: ref.kind, scopeId: ref.scopeId });
      }
    }
  }
  return [...failed.values()];
}
