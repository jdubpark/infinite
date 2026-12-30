import type { EvidenceStore } from "../evidence/store.js";
import type { GoalService } from "../goals.js";
import type { HaltService } from "../halt/service.js";
import type { IntakeService } from "../intake.js";
import type { IntakeSlackSurface } from "../intake-slack.js";
import type { IntakeStore } from "../intake-store.js";
import type { MirroredProjects } from "../mirrored-projects.js";
import type { MissionService } from "../missions.js";
import type { PermissionDelegationService } from "../permission-delegation.js";
import type { ProjectContexts } from "../project-context.js";
import type { ProjectGroupService } from "../project-groups.js";
import type { RepoEnrollmentService } from "../repo-enrollment.js";
import {
  registerRequestFenceDrain,
  type AuthorityFence,
  type RequestFenceContext,
} from "../permission-write-fence.js";
import type { Config } from "../types.js";
import { AuthorityCoordinator, isPermissionScope } from "./coordinator.js";
import type { AuthorityDeviceAuthSource } from "./scope-resolver.js";
import { EffectGate } from "./effect-gate.js";
import { mergeSessionIntoEntityProvenance, recordInitialEntityProvenance } from "./egress-provenance.js";
import { openAuthorityLedger, type AuthorityLedger } from "./ledger.js";
import { AuthorityReconciler, type LegacyIntakeMigrator } from "./reconciler.js";
import {
  sha256Canonical,
  type AuthorityAuditHook,
  type AuthorityChangeHint,
  type AuthorityHintBus,
  type ConformanceTracer,
  type ScopeKey,
} from "./types.js";

export class InMemoryAuthorityHintBus implements AuthorityHintBus {
  private readonly listeners = new Set<(hint: AuthorityChangeHint) => void>();

  publish(_event: "authority.changed", hint: AuthorityChangeHint): void {
    for (const listener of [...this.listeners]) {
      try { listener(hint); } catch {}
    }
  }

  subscribe(_event: "authority.changed", listener: (hint: AuthorityChangeHint) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}

export interface AuthorityRuntime {
  readonly ledger?: AuthorityLedger;
  readonly effectGate: EffectGate;
  readonly hintBus: AuthorityHintBus;
  readonly coordinator: AuthorityCoordinator;
  readonly reconciler: AuthorityReconciler;
  startReconciliation(): void;
  settleWriteFence(
    basePermissionSettle: () => Promise<AuthorityFence>,
    context?: RequestFenceContext,
  ): Promise<AuthorityFence>;
}

export function attachEntityProvenanceHooks(options: {
  authority: { coordinator: AuthorityCoordinator; ledger?: AuthorityLedger };
  projectContexts: ProjectContexts;
  missions: Pick<MissionService, "list" | "onChange">;
  goals: Pick<GoalService, "useOnCreated">;
}): void {
  const { authority, projectContexts, missions, goals } = options;
  const knownMissions = new Set<string>(missions.list().map(mission => mission.id));
  const mergedSessions = new Set<string>();
  missions.onChange(mission => {
    if (!knownMissions.has(mission.id)) {
      knownMissions.add(mission.id);
      recordInitialEntityProvenance(authority, projectContexts, "mission", mission.id, mission.repoProjectIds);
    }
    const coordSessionId = mission.coordinator?.sessionId;
    if (coordSessionId) {
      const pair = `${mission.id}:${coordSessionId}`;
      const ledger = authority.ledger ?? authority.coordinator.ledger;
      if (!mergedSessions.has(pair) && ledger?.readProvenanceState("session", coordSessionId)) {
        const merged = mergeSessionIntoEntityProvenance(ledger, "mission", mission.id, coordSessionId);
        if (merged.ok) mergedSessions.add(pair);
      }
    }
  });
  goals.useOnCreated(goal => {
    recordInitialEntityProvenance(authority, projectContexts, "goal", goal.id, [goal.projectId]);
  });
}

export function createAuthorityRuntime(options: {
  config: Config;
  key: Buffer;
  evidence: EvidenceStore;
  halt: HaltService;
  deviceAuth?: AuthorityDeviceAuthSource;
  enrollment: RepoEnrollmentService;
  mirroredProjects?: MirroredProjects;
  delegation?: PermissionDelegationService;
  projectContexts: ProjectContexts;
  groups: Pick<ProjectGroupService, "get" | "list" | "ownerMoveMark">;
  audienceGuard?: {
    workspacesAllowed(): boolean;
    workspaceBindings?(): Map<string, unknown>;
  };
  intakeStore?: IntakeStore;
  intake?: IntakeService;
  intakeSlack?: IntakeSlackSurface;
  migrateLegacyIntake?: LegacyIntakeMigrator;
  effectGate?: EffectGate;
  hintBus?: AuthorityHintBus;
  tracer?: ConformanceTracer;
  audit?: AuthorityAuditHook;
  now?: () => number;
  skipInitialReconcile?: boolean;
}): AuthorityRuntime {
  const ledger = openAuthorityLedger(options.evidence);
  const effectGate = options.effectGate ?? new EffectGate({ clock: options.now, tracer: options.tracer });
  const hintBus = options.hintBus ?? new InMemoryAuthorityHintBus();
  const coordinator = new AuthorityCoordinator({
    config: options.config,
    key: options.key,
    halt: options.halt,
    deviceAuth: options.deviceAuth,
    enrollment: options.enrollment,
    mirroredProjects: options.mirroredProjects,
    delegation: options.delegation,
    projectContexts: options.projectContexts,
    groups: options.groups,
    audienceGuard: options.audienceGuard,
    ledger,
    effectGate,
    hintBus,
    tracer: options.tracer,
    audit: options.audit,
    now: options.now,
  });
  const reconciler = new AuthorityReconciler({ coordinator, hintBus, tracer: options.tracer });

  options.halt.useAuthorityHooks({
    effectGate,
    epochFloor: () => coordinator.haltEpochFloor(),
    pendingRecoveryHolds: () => coordinator.pendingHaltRecoveryHolds(),
    onReloadedEpochs: () => coordinator.checkPendingHaltRecovery(),
    onEpochAdvanced: event => {
      const at = coordinator.nowIso();
      if (event.target.scope === "host") {
        coordinator.syncScopeToLedger(
          {
            kind: "host-halt",
            scopeId: "host",
            generation: event.epochs.hostGen,
            retiredThrough: Math.max(0, event.epochs.hostGen - 1),
            active: true,
            bindingDigest: sha256Canonical({ host: event.epochs.host }),
            updatedAt: at,
          },
          event.fromGeneration,
          event.action,
          undefined,
          { deferHint: true },
        );
      } else {
        const projectId = event.target.projectId;
        const gen = event.epochs.projectGens[projectId] ?? 1;
        coordinator.syncScopeToLedger(
          {
            kind: "project-halt",
            scopeId: projectId,
            generation: gen,
            retiredThrough: Math.max(0, gen - 1),
            active: true,
            bindingDigest: sha256Canonical({ projectId, uuid: event.epochs.projects[projectId] ?? "" }),
            updatedAt: at,
          },
          event.fromGeneration,
          event.action,
          undefined,
          { deferHint: true },
        );
      }
    },
    onQuiescedScopes: scopes => {
      coordinator.publishChangedHint(scopes);
    },
    onDrainSettled: (scopes, result) => {
      registerRequestFenceDrain(scopes, Promise.resolve(result));
    },
  });

  options.delegation?.useAuthorityHook(changes => {
    const at = coordinator.nowIso();
    const scopes: ScopeKey[] = [];
    for (const change of changes) {
      const scope: ScopeKey = { kind: "delegation", scopeId: change.projectId };
      scopes.push(scope);
      coordinator.syncScopeToLedger(
        {
          kind: "delegation",
          scopeId: change.projectId,
          generation: change.generation,
          retiredThrough: change.retiredThrough,
          active: change.active,
          bindingDigest: change.bindingDigest,
          updatedAt: at,
        },
        change.fromGeneration,
        change.action,
        undefined,
        { deferHint: true },
      );
    }
    if (scopes.length > 0) {
      const drain = coordinator.fenceAfterCommit(scopes);
      registerRequestFenceDrain(scopes, drain);
    }
  });

  options.enrollment.useAuthorityHooks({
    effectGate,
    onEnrollmentChanged: event => {
      const at = coordinator.nowIso();
      const moveMark = options.groups.ownerMoveMark(event.projectId);
      const savedRevision = (() => {
        try { return options.enrollment.get(event.projectId).revision; } catch { return 0; }
      })();
      const scope: ScopeKey = { kind: "enrollment", scopeId: event.projectId };
      coordinator.syncScopeToLedger(
        {
          kind: "enrollment",
          scopeId: event.projectId,
          generation: event.generation,
          retiredThrough: event.retiredThrough,
          active: event.active,
          bindingDigest: sha256Canonical({
            projectId: event.projectId,
            pathDigest: event.pathDigest,
            moveMark,
            revision: savedRevision,
          }),
          updatedAt: at,
        },
        event.fromGeneration,
        event.action,
        undefined,
        { deferHint: true },
      );
      if (!effectGate.isDraining(scope)) {
        const drain = coordinator.fenceAfterCommit([scope]);
        registerRequestFenceDrain([scope], drain);
      }
    },
  });

  options.projectContexts.useAuthorityHooks({
    onContextChanged: event => {
      const scope: ScopeKey = { kind: "context-self", scopeId: event.projectId };
      coordinator.syncScopeToLedger(
        {
          kind: "context-self",
          scopeId: event.projectId,
          generation: event.generation,
          retiredThrough: Math.max(0, event.generation - 1),
          active: true,
          bindingDigest: event.bindingDigest,
          updatedAt: coordinator.nowIso(),
        },
        event.fromGeneration,
        event.fromGeneration === 0 ? "init" : "update",
        undefined,
        { deferHint: true },
      );
      const drain = coordinator.fenceAfterCommit([scope]);
      registerRequestFenceDrain([scope], drain);
    },
    onLinksChanged: event => {
      const at = coordinator.nowIso();
      const scopes: ScopeKey[] = [{ kind: "context-graph", scopeId: event.sourceProjectId }];
      coordinator.syncScopeToLedger(
        {
          kind: "context-graph",
          scopeId: event.sourceProjectId,
          generation: event.graphGen,
          retiredThrough: Math.max(0, event.graphGen - 1),
          active: true,
          bindingDigest: event.graphBindingDigest,
          updatedAt: at,
        },
        event.fromGraphGen,
        event.fromGraphGen === 0 ? "init" : "update",
        undefined,
        { deferHint: true },
      );
      for (const link of event.links) {
        const linkId = `${event.sourceProjectId}->${link.targetProjectId}`;
        scopes.push({ kind: "context-link", scopeId: linkId });
        coordinator.syncScopeToLedger(
          {
            kind: "context-link",
            scopeId: linkId,
            generation: link.linkGen,
            retiredThrough: link.active ? Math.max(0, link.linkGen - 1) : link.linkGen,
            active: link.active,
            bindingDigest: link.bindingDigest,
            updatedAt: at,
          },
          link.fromLinkGen,
          link.active ? (link.fromLinkGen === 0 ? "init" : "grant") : "revoke",
          undefined,
          { deferHint: true },
        );
      }
      const drain = coordinator.fenceAfterCommit(scopes);
      registerRequestFenceDrain(scopes, drain);
    },
  });

  if (options.intakeStore) {
    reconciler.registerIntakeStore(
      options.intakeStore,
      issueId => {
        options.intakeSlack?.cancelIssueTimers?.(issueId);
      },
      options.migrateLegacyIntake,
    );
  }

  const startReconciliation = () => {
    coordinator.reconcileStartup();
    reconciler.reconcileNow("startup");
  };

  if (!options.skipInitialReconcile) {
    startReconciliation();
  }

  return {
    ledger,
    effectGate,
    hintBus,
    coordinator,
    reconciler,
    startReconciliation,
    async settleWriteFence(basePermissionSettle, context): Promise<AuthorityFence> {
      const permissionResult = await basePermissionSettle().catch((): AuthorityFence => ({ deliveryFence: "uncertain" }));
      const drains = context?.drains ?? [];
      const extraScopes = context?.scopes ?? [];
      const drainOutcomes = await Promise.all(
        drains.map(async item => ({
          scopes: item.scopes,
          result: await item.promise.catch(() => ({ fenced: false as const, authorityFence: "uncertain" as const, remainingEffectIds: [] as string[] })),
        })),
      );
      const alreadyDrainedKeys = new Set(drains.flatMap(item => item.scopes.map(scope => `${scope.kind}:${scope.scopeId}`)));
      const remainingScopes = extraScopes.filter(scope => !alreadyDrainedKeys.has(`${scope.kind}:${scope.scopeId}`));
      if (remainingScopes.length > 0) {
        const extra = await coordinator.fenceAfterCommit(remainingScopes).catch(() => ({
          fenced: false as const,
          authorityFence: "uncertain" as const,
          remainingEffectIds: [] as string[],
        }));
        drainOutcomes.push({ scopes: remainingScopes, result: extra });
      }
      let timedOut = false;
      let permissionDrainTimedOut = false;
      for (const outcome of drainOutcomes) {
        if (!outcome.result.fenced) {
          timedOut = true;
          if (outcome.scopes.some(scope => isPermissionScope(scope.kind))) {
            permissionDrainTimedOut = true;
          }
        }
      }
      const permissionUncertain = permissionResult.deliveryFence === "uncertain" || permissionDrainTimedOut;
      return {
        ...(permissionUncertain ? { deliveryFence: "uncertain" as const } : {}),
        ...(timedOut ? { authorityFence: "uncertain" as const } : {}),
      };
    },
  };
}
