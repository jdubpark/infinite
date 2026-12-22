import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { GATE_SETUP_MINUTES, isOpen, type GateOutcome, type SearchState } from "./search-engine.js";
import { pinDigest } from "./pin-result.js";
import { spriteChecksEnabled } from "./sprites/check-run.js";
import { commandDigest } from "./objective-input.js";
import { readSearchPins, searchPinsHold, type SearchPins } from "./team-search-pins.js";
import { activeTeamRun, commitId, teamRunDirectory } from "./team-kernel.js";
import type { ChallengerLaunch } from "./team-launcher.js";
import { newWitness, operationCensus, readProcessTable, recordCommand, type ProcessIdentity, type ProcessWitness } from "./process-census.js";
import { ANCHOR_SETTLE_MS } from "./team-command-fence.js";
import type { SearchHost, SearchHolder, TeamSearchRuntime } from "./team-search-runtime.js";
import type { TeamCommand, TeamMember, TeamReport, TeamRun, TeamTask } from "./team-types.js";
import type { Config, Provider } from "./types.js";
import type { Manager } from "./manager.js";
import type { SpriteMemberWork } from "./sprites/member-work.js";
import { collectIntegrationData } from "./team-consumer.js";
import {
  assertMemberReadOnly,
  assertSearchMemberWorkspace,
  checkoutVerificationCandidate,
  commandScope,
  CommandStopUnconfirmed,
  removeVerificationWorkspace,
  TeamError,
  captureMemberResult,
  integrateMemberResult,
  prepareVerificationWorkspace,
  teamCommand,
  teamGitArgs,
  teamOperationCommand,
} from "./team-workspace.js";

export type SearchOperation = {
  id: string;
  taskId: string;
  mode: SearchState["mode"];
  baseCommit: string;
  command: string;
  criterionId: string;
  prefixDigest?: string;
} & (
  | { effect: "capture"; memberId: string }
  | { effect: "gate"; verificationId: string; commit: string; memberId?: string; tree?: string;
      objectiveVersion: number; recordDigest: string; pinDigest: string }
);

export interface TeamSearchServiceAdapter {
  readonly memberWork: Pick<SpriteMemberWork, "collect">;
  readonly config: Config;
  readonly manager: { hostLoad: Pick<Manager["hostLoad"], "held"> };
  spriteChecks?(run: TeamRun): boolean;
  readonly closed: boolean;
  nowMs(): number;
  currentDate(): Date;
  limited(): ReadonlySet<Provider>;
  startCandidateIds(run: TeamRun, task: TeamTask): readonly string[];
  requiredChecks(run: TeamRun): readonly TeamCommand[] | undefined;
  prefixFor(run: TeamRun): TeamCommand | undefined;
  freeSessionSlots(): number;
  activeWorkerCount(run: TeamRun): number;
  enqueue(runId: string, task: () => void | Promise<void>): Promise<unknown>;
  save(holder: SearchHolder): void;
  event(holder: SearchHolder, text: string): void;
  block(holder: SearchHolder, error: unknown, sourceMember?: TeamMember): void;
  stopped(member: TeamMember): Promise<unknown>;
  assertRunPath(holder: SearchHolder, path: string): string;
  isPending(holder: SearchHolder): boolean;
  isHalted(holder: SearchHolder): boolean;
  isExploratoryStart?(run: TeamRun, task: TeamTask): boolean;
  operation<T>(
    holder: SearchHolder,
    kind: "result" | "gate",
    perform: (signal: AbortSignal) => Promise<T>,
    complete: (value: T) => void,
    sourceMember?: TeamMember,
    sourceWorkspace?: "member" | "integration",
    search?: SearchOperation,
  ): void;
  pauseRun(holder: SearchHolder, reason: string): void;
  prepareChallengers(holder: SearchHolder, launch: ChallengerLaunch): void;
  recordIntegrated(
    holder: SearchHolder,
    member: TeamMember,
    task: TeamTask,
    data: {
      commit: string | undefined;
      head: string;
      diff?: string;
      changes?: TeamRun["changes"];
      changedPaths?: { paths: string[]; truncated: boolean };
      reportSummary?: string;
      report?: Extract<TeamReport, { kind: "result" }>;
    },
  ): void;
  onReleaseResult(holder: SearchHolder, member: TeamMember): void;
  runtime(): TeamSearchRuntime;
}

function searchAssignment(run: TeamRun, search: SearchState, memberId: string) {
  const searches = run.searches?.filter(item => item.id === search.id) ?? [];
  const current = searches[0];
  const members = run.members.filter(item => item.memberId === memberId);
  const member = members[0];
  const contestants = current?.contestants.filter(item => item.memberId === memberId) ?? [];
  const contestant = contestants[0];
  const tasks = run.tasks.filter(item => item.id === search.decisionKey && item.revision === run.revision);
  const task = tasks[0];
  if (searches.length !== 1 || !current || !isOpen(current) || current.baseCommit !== search.baseCommit || current.decisionKey !== search.decisionKey ||
      tasks.length !== 1 || !task || members.length !== 1 || !member || member.runId !== run.id || member.revision !== run.revision ||
      member.role !== "implementer" || member.taskId !== task.id || member.baseCommit !== current.baseCommit || member.workspaceRemovedAt ||
      contestants.length !== 1 || !contestant || contestant.left || contestant.gate)
    throw new TeamError(409, "invalid-search-member", "The search member no longer matches its assignment.");
  return { member, contestant, task, current };
}

function gateCandidate(run: TeamRun, search: SearchState, memberId: string, commit: string) {
  const { member, contestant, task, current } = searchAssignment(run, search, memberId);
  const tree = contestant.tree;
  if (!contestant.captured || contestant.commit !== commit || !tree || !commitId.test(tree) ||
      current.mode === "measure" && (task.status !== "integrated" || task.memberId !== memberId || task.commit !== commit))
    throw new TeamError(409, "invalid-search-result", "The gate needs the original captured member result.");
  return { cwd: member.cwd, tree };
}

const prefixLaunchErrors = new Set([125, 126, 127, ...Object.values(constants.signals).map(signal => 128 + signal)]);

function gateExit(code: number, prefixed: boolean): GateOutcome {
  if (code === 0) return "pass";
  if (prefixed && prefixLaunchErrors.has(code)) return "setup-failed";
  return "fail";
}

async function gateHoldReason(witness: ProcessWitness, destination: string, prefix?: TeamCommand, earlier?: ProcessIdentity[]) {
  for (const wait of [0, 250, 500, 1000]) {
    if (wait) await delay(wait);
    const census = await operationCensus(witness, destination, prefix, earlier);
    if (!census.ok) return "the process census failed";
    if (!census.findings.length) return;
    const live = census.findings.find(finding => finding.reason !== "unreadable");
    if (live) return `process ${live.pid} is still present (${live.reason})`;
  }
  return "the process census still has unreadable entries";
}

const searchKey = (holder: SearchHolder, search: SearchState) => JSON.stringify([holder.run.id, search.id]);

export function createTeamSearchHost(adapter: TeamSearchServiceAdapter): SearchHost {
  type Scheduled = { run: TeamRun; base: boolean; yield?: () => void };
  const operations = new Map<string, Scheduled>();
  const yieldBase = (run: TeamRun) => {
    for (const operation of operations.values()) if (operation.run === run) operation.yield?.();
  };
  const challengerControllers = new Map<string, AbortController>();
  const controllers = new Map<string, Set<AbortController>>();

  const track = (key: string, controller: AbortController) => {
    const set = controllers.get(key) ?? new Set<AbortController>();
    controllers.set(key, set);
    set.add(controller);
    return () => {
      set.delete(controller);
      if (!set.size && controllers.get(key) === set) controllers.delete(key);
    };
  };

  const canApplyResult = ({ run }: SearchHolder, member: TeamMember, task: TeamTask) =>
    member.revision === run.revision && task.revision === run.revision &&
    run.members.includes(member) && run.tasks.includes(task);

  const scheduleDeferred = (holder: SearchHolder, search: SearchState, fn: () => void) => {
    const controller = new AbortController();
    const untrack = track(searchKey(holder, search), controller);
    const timer = setTimeout(() => {
      void adapter.enqueue(holder.run.id, () => {
        if (!adapter.closed && !controller.signal.aborted) fn();
      }).catch(() => {}).finally(untrack);
    }, 50);
    controller.signal.addEventListener("abort", () => { clearTimeout(timer); untrack(); }, { once: true });
  };

  const abortSearch = (key: string) => {
    const active = controllers.get(key);
    controllers.delete(key);
    if (active) for (const controller of active) controller.abort();
  };

  const abandonCandidate = (holder: SearchHolder, search: SearchState) => {
    adapter.event(holder, "The host could not verify the captured member commit. It abandoned the search.");
    adapter.runtime().dispatchEvent(holder, search.id, { kind: "halt", reason: "block" });
  };

  const setupCommandFor = (run: TeamRun): TeamCommand | undefined => {
    const configured = run.handoff?.project ?? adapter.config.projects.find(project => project.id === run.projectId)?.team;
    return run.establishChecks ? run.verification?.setup : configured?.setup;
  };

  const spriteChecks = (run: TeamRun) => spriteChecksEnabled(adapter.config.sprites, run) || Boolean(adapter.spriteChecks?.(run));

  const operate = <T>(
    holder: SearchHolder, search: SearchState, intent: SearchOperation, perform: (signal: AbortSignal) => Promise<T>,
    complete: (value: T) => void, member?: TeamMember,
  ) => {
    const { run } = holder;
    const { revision, workspace } = run;
    const key = JSON.stringify([run.id, revision, intent.id, intent.effect, intent.memberId]);
    if (operations.has(key)) return;
    const controller = new AbortController();
    const scheduled: Scheduled = { run, base: intent.effect === "gate" && !intent.memberId && intent.mode === "live" };
    operations.set(key, scheduled);
    const untrack = track(searchKey(holder, search), controller);
    const release = () => {
      untrack();
      if (operations.get(key) === scheduled) operations.delete(key);
    };
    controller.signal.addEventListener("abort", release, { once: true });
    const current = () => {
      if (adapter.closed || controller.signal.aborted || adapter.isHalted(holder) || holder.run !== run ||
          run.revision !== revision || run.workspace !== workspace || !activeTeamRun(run.status)) return;
      const latest = run.searches?.find(item => item.id === intent.id);
      if (!latest || !isOpen(latest) || latest.mode !== intent.mode || latest.decisionKey !== intent.taskId ||
          latest.baseCommit !== intent.baseCommit || latest.command !== intent.command || latest.criterionId !== intent.criterionId) return;
      return latest;
    };
    const start = () => {
      const latest = current();
      if (!latest) return release();
      if (latest.holdUntil && adapter.nowMs() >= Date.parse(latest.holdUntil)) {
        release();
        adapter.runtime().dispatchEvent(holder, intent.id, { kind: "tick" });
        return;
      }
      if (!scheduled.base) yieldBase(run);
      if (adapter.isPending(holder) || adapter.manager.hostLoad.held() ||
          scheduled.base && [...operations.values()].some(other => other.run === run && !other.base))
        return scheduleDeferred(holder, latest, start);
      const prefix = adapter.prefixFor(run);
      if (spriteChecks(run) || (prefix && commandDigest(prefix)) !== intent.prefixDigest) {
        release();
        adapter.event(holder, "The selected verification backend is unavailable for search.");
        adapter.runtime().dispatchEvent(holder, intent.id, { kind: "halt", reason: "block" });
        return;
      }
      try {
        if (scheduled.base) scheduled.yield = () => {
          if (current()) adapter.runtime().dispatchEvent(holder, intent.id, { kind: "base", outcome: "yielded", ms: 0 });
        };
        adapter.operation(holder, intent.effect === "gate" ? "gate" : "result", async signal => {
          signal.addEventListener("abort", release, { once: true });
          const combined = AbortSignal.any([signal, controller.signal]);
          try { return await perform(combined); }
          catch (error) { release(); throw error; }
        }, value => {
          release();
          if (current()) complete(value);
        }, member, "member", intent);
      } catch (error) {
        release();
        adapter.block(holder, error, member);
      }
    };
    start();
  };

  return {
    spriteChecks,
    get config() { return adapter.config; },
    now: () => new Date(adapter.nowMs()).toISOString(),
    limited: () => adapter.limited(),
    startCandidateIds: (run, task) => adapter.startCandidateIds(run, task),
    requiredChecks: run => adapter.requiredChecks(run),
    freeSessionSlots: () => adapter.freeSessionSlots(),
    activeWorkerCount: run => adapter.activeWorkerCount(run),
    save: holder => adapter.save(holder),
    event: (holder, text) => adapter.event(holder, text),
    isExploratoryStart: adapter.isExploratoryStart ? (run, task) => adapter.isExploratoryStart!(run, task) : undefined,

    close() {
      for (const key of controllers.keys()) abortSearch(key);
      operations.clear();
      challengerControllers.clear();
    },

    runCheckCommand(holder, search, command, commit, memberId) {
      const run = holder.run;
      const checkMinutes = adapter.config.teams?.checkMinutes ?? 60;
      const gateMs = Math.min(checkMinutes, adapter.runtime().policyFor(run).gateMinutes) * 60_000;
      const prepareMs = GATE_SETUP_MINUTES * 60_000;
      const prefix = structuredClone(adapter.prefixFor(run));
      const setup = structuredClone(setupCommandFor(run));
      const check = structuredClone(command);
      const digest = commandDigest(check);
      const revision = run.revision;
      const { id, criterionId, decisionKey, baseCommit, mode } = search;
      let candidate: ReturnType<typeof gateCandidate> | undefined;
      try {
        candidate = memberId === undefined ? undefined : gateCandidate(run, search, memberId, commit);
        if (!candidate && commit !== baseCommit) return abandonCandidate(holder, search);
      } catch { return abandonCandidate(holder, search); }
      const target = () => {
        const current = run.searches?.find(item => item.id === id);
        const tasks = run.tasks.filter(task => task.id === decisionKey && task.revision === revision);
        const task = tasks[0];
        if (spriteChecks(run) || !isDeepStrictEqual(prefix, adapter.prefixFor(run)) || !isDeepStrictEqual(setup, setupCommandFor(run)) ||
            !current || !isOpen(current) || run.revision !== revision || current.decisionKey !== decisionKey ||
            current.baseCommit !== baseCommit || current.criterionId !== criterionId || current.command !== digest ||
            current.mode !== mode || tasks.length !== 1 || !task) return;
        if (memberId !== undefined) {
          try {
            const latest = gateCandidate(run, current, memberId, commit);
            if (!candidate || latest.cwd !== candidate.cwd || latest.tree !== candidate.tree) return;
          } catch { return; }
        }
        const resolved = adapter.runtime().resolveTaskCriterion(holder, task);
        if (resolved?.criterion.id === criterionId && resolved.criterion.check.kind === "command" &&
            resolved.criterion.check.command === digest) return resolved;
      };

      const resolved = target();
      const objectiveVersion = run.goal?.record?.version;
      if (!resolved?.criterion.pinned || !objectiveVersion) {
        adapter.event(holder, "The host could not verify the selected backend and pinned search check.");
        adapter.runtime().dispatchEvent(holder, id, { kind: "halt", reason: "block" });
        return;
      }
      const verificationId = randomUUID();
      const intent: SearchOperation = { id, taskId: decisionKey, baseCommit, mode, command: digest, criterionId,
        prefixDigest: prefix && commandDigest(prefix), effect: "gate", verificationId, commit, memberId, tree: candidate?.tree,
        objectiveVersion, recordDigest: resolved.recordDigest, pinDigest: pinDigest(resolved.criterion.pinned) };
      operate(holder, search, intent, async signal => {
        const started = adapter.nowMs();
        const { workspace } = run;
        const root = teamRunDirectory(workspace);
        const witness = newWitness();
        const preparation = new AbortController();
        const timer = setTimeout(() => preparation.abort(), prepareMs).unref();
        const preparing = AbortSignal.any([signal, preparation.signal]);
        const expired = () => preparation.signal.aborted || adapter.nowMs() - started >= prepareMs;
        let earlier: ProcessIdentity[] | undefined;
        let destination: string | undefined;
        let outcome: GateOutcome = "setup-failed";
        let stage: "identity" | "pins" | "setup" | "command" = "identity";
        let pins: SearchPins | undefined;
        const stillPinned = () => searchPinsHold(target(), commit, pins);
        let blocked: unknown;
        let holdReason: string | undefined;
        let interrupted = false;
        let ms: number;
        try {
          adapter.assertRunPath(holder, workspace);
          if (target()?.recordDigest !== intent.recordDigest) {
            stage = "pins";
            throw new TeamError(409, "invalid-search-pins", "The search criterion changed while the gate waited.");
          }
          earlier = (await readProcessTable()).rows.map(({ pid, start }) => ({ pid, start }));
          const verification = await prepareVerificationWorkspace(workspace, verificationId, baseCommit, prefix, preparing, path => {
            adapter.assertRunPath(holder, path);
            destination = path;
          });
          adapter.assertRunPath(holder, verification.workspace);
          if (candidate) {
            adapter.assertRunPath(holder, candidate.cwd);
            await assertSearchMemberWorkspace(root, candidate.cwd, prefix, preparing);
            await checkoutVerificationCandidate(verification, candidate.cwd, commit, candidate.tree, prefix, preparing);
          }
          stage = "pins";
          pins = await readSearchPins(resolved, verification.workspace, commit, prefix, preparing);
          if (!stillPinned()) throw new TeamError(409, "invalid-search-pins", "The gate could not verify its pinned criterion.");
          const parent = commandScope.getStore();
          const execute = async (step: TeamCommand, signal: AbortSignal, limit: number) => {
            const result = await commandScope.run({
              starting: () => parent?.starting(),
              started: pid => {
                if (pid !== undefined) recordCommand(witness, pid);
                parent?.started(pid);
              },
            }, () => teamOperationCommand(step, verification.workspace, signal, limit, prefix));
            if (result.leftover) {
              blocked = new CommandStopUnconfirmed(result.output, result.exitCode);
              throw blocked;
            }
            return result;
          };
          stage = "setup";
          if (expired()) outcome = "timeout";
          else if (setup) {
            const result = await execute(setup, preparing, checkMinutes * 60_000);
            if (result.interrupted) outcome = "timeout";
            else if (result.exitCode !== 0) outcome = "setup-failed";
            else {
              await assertMemberReadOnly(verification.workspace, commit, prefix, preparing, "setup");
              stage = "command";
            }
          } else stage = "command";
          if (stage === "command" && setup && !stillPinned()) stage = "pins";
          clearTimeout(timer);
          if (stage === "command" && expired()) outcome = "timeout";
          else if (stage === "command" && !signal.aborted) {
            const result = await execute(check, signal, gateMs);
            if (result.interrupted) outcome = "timeout";
            else if (!signal.aborted && result.exitCode !== null) {
              await assertMemberReadOnly(verification.workspace, commit, prefix, signal, "verification");
              outcome = gateExit(result.exitCode, Boolean(prefix));
            }
          }
        } catch (error) {
          interrupted = error instanceof CommandStopUnconfirmed && !blocked;
          if (interrupted || preparing.aborted) outcome = "timeout";
        } finally {
          clearTimeout(timer);
          ms = Math.max(0, adapter.nowMs() - started);
          if (destination) {
            try {
              if (prefix && interrupted) await delay(ANCHOR_SETTLE_MS);
              const configuredRoot = adapter.assertRunPath(holder, destination);
              holdReason = await gateHoldReason(witness, destination, prefix, earlier);
              if (holdReason) blocked ??= new CommandStopUnconfirmed("");
              if (!blocked) await removeVerificationWorkspace(root, destination, prefix, configuredRoot);
            } catch (error) { blocked ??= error; }
          }
        }
        if (blocked) {
          if (destination && holdReason) {
            const name = basename(destination);
            await adapter.enqueue(run.id, () => adapter.event(holder, `The host kept verification/${name} because ${holdReason}.`));
          }
          throw blocked;
        }
        return { stage, outcome, ms, stillPinned };
      }, ({ stage, outcome, ms, stillPinned }) => {
        if (stage === "identity" && memberId !== undefined) return abandonCandidate(holder, search);
        if (stage === "pins" || (stage !== "identity" && !stillPinned())) {
          adapter.event(holder, "The host could not verify the pinned search check. It abandoned the search.");
          adapter.runtime().dispatchEvent(holder, id, { kind: "halt", reason: "block" });
          return;
        }
        adapter.runtime().onGateCompleted(holder, id, { outcome, ms, ...(memberId ? { memberId } : {}) });
      });
    },

    captureCandidate(holder, search, member, task) {
      const run = holder.run;
      const { cwd, memberId, baseCommit } = member;
      const paths = [...task.paths];
      const prefix = structuredClone(adapter.prefixFor(run));
      const assigned = () => {
        try {
          const assignment = searchAssignment(run, search, memberId);
          return assignment.member === member && assignment.task === task && member.cwd === cwd && member.baseCommit === baseCommit &&
            member.report?.kind === "result" && assignment.contestant.resultAt && !assignment.contestant.captured &&
            isDeepStrictEqual(task.paths, paths) && isDeepStrictEqual(prefix, adapter.prefixFor(run));
        } catch { return false; }
      };
      const intent: SearchOperation = { id: search.id, taskId: task.id, mode: search.mode, baseCommit, command: search.command,
        criterionId: search.criterionId, prefixDigest: prefix && commandDigest(prefix), effect: "capture", memberId };
      operate<Parameters<TeamSearchRuntime["onMemberCaptured"]>[2] | undefined>(holder, search, intent, async signal => {
        if (!assigned()) return;
        try {
          adapter.assertRunPath(holder, cwd);
          await assertSearchMemberWorkspace(teamRunDirectory(run.workspace), cwd, prefix, signal);
        } catch (error) {
          if (error instanceof CommandStopUnconfirmed) throw error;
          return;
        }
        await adapter.memberWork.collect(holder, member, signal);
        if (signal.aborted || !assigned()) return;
        let scope: "ok" | "violation" = "ok";
        let commit = "", tree = "";
        try {
          const captured = await captureMemberResult(cwd, baseCommit, paths, prefix, signal, { retainForSearch: true });
          if (captured && !signal.aborted) {
            const rev = await teamCommand({ command: "git", args: teamGitArgs(cwd, ["rev-parse", "--verify", `${captured}^{tree}`]) }, cwd, signal, 30000, prefix);
            if (rev.leftover) throw new CommandStopUnconfirmed(rev.output, rev.exitCode);
            if (rev.exitCode !== 0 || rev.interrupted || rev.truncated || !commitId.test(rev.stdout.trim())) return;
            commit = captured;
            tree = rev.stdout.trim();
          }
        } catch (error) {
          if (error instanceof CommandStopUnconfirmed) throw error;
          if (!(error instanceof TeamError && error.code === "task-scope-violation")) return;
          scope = "violation";
        }
        return { memberId, commit, tree, scope, empty: !commit };
      }, captured => {
        if (!captured || !assigned()) return abandonCandidate(holder, search);
        adapter.runtime().onMemberCaptured(holder, search.id, captured);
      }, member);
    },

    startChallengers(holder, search, task, launch, profiles, baseCommit) {
      const { run } = holder;
      const { revision, workspace } = run;
      const { id, command, criterionId, decisionKey } = search;
      const primary = search.contestants[0]?.memberId;
      const launchKey = `${searchKey(holder, search)}:${launch}`;
      if (challengerControllers.has(launchKey)) return;
      const controller = new AbortController();
      const untrack = track(searchKey(holder, search), controller);
      challengerControllers.set(launchKey, controller);
      const release = () => {
        untrack();
        if (challengerControllers.get(launchKey) === controller) challengerControllers.delete(launchKey);
      };
      controller.signal.addEventListener("abort", release, { once: true });
      const original = structuredClone(profiles);
      const pending = () => run.searches?.find(item => item.id === id && item.launches === launch && item.pending &&
        item.baseCommit === baseCommit && item.command === command && item.criterionId === criterionId &&
        item.decisionKey === decisionKey && item.contestants[0]?.memberId === primary);
      const eligible = () => {
        const current = pending();
        if (!current || adapter.closed || controller.signal.aborted || adapter.isHalted(holder) || !activeTeamRun(run.status) ||
            holder.run !== run || run.revision !== revision || run.workspace !== workspace) return [];
        return adapter.runtime().pendingChallengerProfiles(holder, current, task)
          .filter(profile => original.some(requested => isDeepStrictEqual(requested, profile)));
      };
      const complete = (members: TeamMember[]) => {
        release();
        if (adapter.closed || !pending()) return;
        const challengers = members.map(member => ({ memberId: member.memberId, profileId: member.modelProfile!.id }));
        adapter.runtime().dispatchEvent(holder, id, { kind: "started", launch, challengers });
      };
      const prepare = () => {
        if (adapter.closed || controller.signal.aborted || !pending()) return release();
        yieldBase(run);
        if (adapter.isPending(holder)) return scheduleDeferred(holder, search, prepare);
        try {
          adapter.prepareChallengers(holder, { task, baseCommit, signal: controller.signal, eligible, complete });
        } catch (error) {
          release();
          adapter.block(holder, error);
        }
      };
      void adapter.enqueue(run.id, prepare).catch(release);
    },

    cancelChallengerLaunch(holder, search, launch) {
      const key = `${searchKey(holder, search)}:${launch}`;
      challengerControllers.get(key)?.abort();
      void adapter.enqueue(holder.run.id, () => {
        const current = holder.run.searches?.find(item => item.id === search.id);
        if (!adapter.closed && current?.pending && current.launches === launch)
          adapter.runtime().dispatchEvent(holder, search.id, { kind: "started", launch, challengers: [] });
      }).catch(() => {});
    },

    stopMember(holder, member, reason) {
      member.stoppedReason = reason;
      if (member.status === "queued") {
        member.status = "stopped";
        adapter.save(holder);
        return;
      }
      void (async () => {
        try {
          const exited = await adapter.stopped(member);
          if (!exited || adapter.closed) return;
          await adapter.enqueue(holder.run.id, () => {
            if (adapter.closed) return;
            member.status = "stopped";
            adapter.save(holder);
          });
        } catch {}
      })();
    },

    stopOperations(holder, search) {
      abortSearch(searchKey(holder, search));
    },

    integrateWinner(holder, search, member, task) {
      const contestant = search.contestants.find(item => item.memberId === member.memberId);
      const commit = contestant?.commit ?? "";
      const run = holder.run;
      if (!commit) return;
      const prefix = adapter.prefixFor(run);
      const controller = new AbortController();
      const untrack = track(searchKey(holder, search), controller);

      const runIntegration = () => {
        if (adapter.closed || controller.signal.aborted || adapter.isHalted(holder) || !canApplyResult(holder, member, task)) {
          untrack();
          return;
        }
        if (adapter.isPending(holder)) {
          scheduleDeferred(holder, search, runIntegration);
          return;
        }
        run.status = "integrating";
        adapter.operation(holder, "result", async opSignal => {
          const combined = new AbortController();
          const abortCombined = () => combined.abort();
          opSignal.addEventListener("abort", abortCombined, { once: true });
          controller.signal.addEventListener("abort", abortCombined, { once: true });
          if (opSignal.aborted || controller.signal.aborted) combined.abort();
          try {
            const head = run.replay ? commit : await integrateMemberResult(run.workspace, member.cwd, commit, prefix, combined.signal);
            return await collectIntegrationData(run, member, commit, head, {
              hasTask: true,
              prefix,
              signal: combined.signal,
              at: new Date(adapter.nowMs()).toISOString(),
            });
          } finally {
            opSignal.removeEventListener("abort", abortCombined);
            controller.signal.removeEventListener("abort", abortCombined);
            untrack();
          }
        }, value => {
          adapter.recordIntegrated(holder, member, task, {
            ...value,
            ...(member.report?.kind === "result" ? { reportSummary: member.report.summary, report: member.report } : {}),
          });
        }, member, "integration");
      };
      runIntegration();
    },

    releaseChampion(holder, search, member, task, state, reason) {
      adapter.event(holder, `Search ${state} (${reason}); continuing with primary task path for ${member.title}.`);
      if (member.report?.kind === "result") {
        const releaseResult = () => {
          if (adapter.closed || adapter.isHalted(holder) || !canApplyResult(holder, member, task)) return;
          if (task.status === "integrated") return;
          if (adapter.isPending(holder)) {
            scheduleDeferred(holder, search, releaseResult);
            return;
          }
          adapter.onReleaseResult(holder, member);
        };
        releaseResult();
        return;
      }
      if (!member.report && member.status === "stopped" && task.status === "running" && task.memberId === member.memberId && !adapter.isHalted(holder) && !reason.startsWith("champion-")) {
        task.status = "pending";
        delete task.memberId;
        adapter.save(holder);
      }
    },

    pauseForBrake(holder, reason) {
      adapter.pauseRun(holder, reason);
    },
  };
}
