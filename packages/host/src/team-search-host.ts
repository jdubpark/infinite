import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { constants } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { GATE_SETUP_MINUTES, isOpen, type GateOutcome, type SearchState } from "./search-engine.js";
import { commandDigest } from "./objective-input.js";
import { readSearchPins, searchPinsHold, type SearchPins } from "./team-search-pins.js";
import { commitId, teamRunDirectory } from "./team-kernel.js";
import { newWitness, operationCensus, readProcessTable, recordCommand, type ProcessIdentity, type ProcessWitness } from "./process-census.js";
import { ANCHOR_SETTLE_MS } from "./team-command-fence.js";
import type { SearchHost, SearchHolder, TeamSearchRuntime } from "./team-search-runtime.js";
import type { TeamCommand, TeamMember, TeamModelProfile, TeamReport, TeamRun, TeamTask } from "./team-types.js";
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
  prepareMemberWorkspace,
  prepareVerificationWorkspace,
  teamCommand,
  teamGitArgs,
  teamOperationCommand,
} from "./team-workspace.js";

export interface TeamSearchServiceAdapter {
  readonly memberWork: Pick<SpriteMemberWork, "collect">;
  readonly config: Config;
  readonly manager: Manager;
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
    kind: "result",
    perform: (signal: AbortSignal) => Promise<T>,
    complete: (value: T) => void,
    sourceMember?: TeamMember,
    sourceWorkspace?: "member" | "integration",
  ): void;
  pauseRun(holder: SearchHolder, reason: string): void;
  newMember(run: TeamRun, role: TeamMember["role"], cwd: string, baseCommit: string, taskId?: string, promptInput?: unknown, pinnedProfile?: TeamModelProfile): TeamMember;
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
  const gateControllers = new Map<string, AbortController>();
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
    timer.unref();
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

  return {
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
      gateControllers.clear();
      challengerControllers.clear();
    },

    runCheckCommand(holder, search, command, commit, memberId) {
      const controller = new AbortController();
      const untrack = track(searchKey(holder, search), controller);
      const key = `${searchKey(holder, search)}:${memberId ?? "base"}`;
      gateControllers.get(key)?.abort();
      gateControllers.set(key, controller);
      const run = holder.run;
      const started = adapter.nowMs();
      const checkMinutes = adapter.config.teams?.checkMinutes ?? 60;
      const gateMs = Math.min(checkMinutes, adapter.runtime().policyFor(run).gateMinutes) * 60_000;
      const prepareMs = GATE_SETUP_MINUTES * 60_000;
      const prefix = adapter.prefixFor(run);
      const setup = setupCommandFor(run);
      const check = structuredClone(command);
      const digest = commandDigest(check);
      const revision = run.revision;
      const { id, criterionId, decisionKey, baseCommit, mode } = search;
      let candidate: ReturnType<typeof gateCandidate> | undefined;
      const target = () => {
        const current = run.searches?.find(item => item.id === id);
        const tasks = run.tasks.filter(task => task.id === decisionKey && task.revision === revision);
        const task = tasks[0];
        if (!current || !isOpen(current) || run.revision !== revision || current.decisionKey !== decisionKey ||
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

      void (async () => {
        const { workspace } = run;
        const root = teamRunDirectory(workspace);
        const witness = newWitness();
        const preparation = new AbortController();
        const timer = setTimeout(() => preparation.abort(), prepareMs).unref();
        const preparing = AbortSignal.any([controller.signal, preparation.signal]);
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
          candidate = memberId === undefined ? undefined : gateCandidate(run, search, memberId, commit);
          if (!candidate && commit !== baseCommit)
            throw new TeamError(409, "invalid-search-base", "The gate needs the recorded search base.");
          const resolved = target();
          earlier = (await readProcessTable()).rows.map(({ pid, start }) => ({ pid, start }));
          const verification = await prepareVerificationWorkspace(workspace, randomUUID(), baseCommit, prefix, preparing, path => {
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
          if (resolved) pins = await readSearchPins(resolved, verification.workspace, commit, prefix, preparing);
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
          else if (stage === "command" && !controller.signal.aborted) {
            const result = await execute(check, controller.signal, gateMs);
            if (result.interrupted) outcome = "timeout";
            else if (!controller.signal.aborted && result.exitCode !== null) {
              await assertMemberReadOnly(verification.workspace, commit, prefix, controller.signal, "verification");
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
        if (adapter.closed || controller.signal.aborted && !blocked) return;
        await adapter.enqueue(run.id, () => {
          if (adapter.closed) return;
          if (blocked) {
            if (destination && holdReason) adapter.event(holder, `The host kept verification/${basename(destination)} because ${holdReason}.`);
            return adapter.block(holder, blocked);
          }
          if (controller.signal.aborted) return;
          if (stage === "identity" && memberId !== undefined) return abandonCandidate(holder, search);
          if (stage === "pins" || (stage !== "identity" && !stillPinned())) {
            adapter.event(holder, "The host could not verify the pinned search check. It abandoned the search.");
            adapter.runtime().dispatchEvent(holder, id, { kind: "halt", reason: "block" });
            return;
          }
          adapter.runtime().onGateCompleted(holder, id, { outcome, ms, ...(memberId ? { memberId } : {}) });
        });
      })().catch(() => {}).finally(() => {
        untrack();
        if (gateControllers.get(key) === controller) gateControllers.delete(key);
      });
    },

    captureCandidate(holder, search, member, task) {
      const run = holder.run;
      const prefix = adapter.prefixFor(run);
      const controller = new AbortController();
      const untrack = track(searchKey(holder, search), controller);
      void (async () => {
        const enqueue = (fn: () => void) => adapter.enqueue(run.id, () => {
          if (!adapter.closed && !controller.signal.aborted) fn();
        });
        try {
          const assignment = searchAssignment(run, search, member.memberId);
          if (assignment.member !== member || assignment.task !== task) return enqueue(() => abandonCandidate(holder, search));
          adapter.assertRunPath(holder, member.cwd);
          await assertSearchMemberWorkspace(teamRunDirectory(run.workspace), member.cwd, prefix, controller.signal);
        } catch {
          return enqueue(() => abandonCandidate(holder, search));
        }
        try { await adapter.memberWork.collect(holder, member, controller.signal); }
        catch (error) { return enqueue(() => adapter.block(holder, error, member)); }
        let scope: "ok" | "violation" = "ok";
        let commit = "", tree = "";
        try {
          const captured = await captureMemberResult(member.cwd, member.baseCommit, task.paths, prefix, controller.signal, { retainForSearch: true });
          if (captured && !controller.signal.aborted) {
            const rev = await teamCommand({ command: "git", args: teamGitArgs(member.cwd, ["rev-parse", "--verify", `${captured}^{tree}`]) }, member.cwd, controller.signal, 30000, prefix);
            if (rev.exitCode !== 0 || rev.interrupted || rev.truncated || !commitId.test(rev.stdout.trim()))
              return enqueue(() => abandonCandidate(holder, search));
            commit = captured;
            tree = rev.stdout.trim();
          }
        } catch (error) {
          if (!(error instanceof TeamError && error.code === "task-scope-violation")) return enqueue(() => abandonCandidate(holder, search));
          scope = "violation";
        }
        return enqueue(() => adapter.runtime().onMemberCaptured(holder, search.id, { memberId: member.memberId, commit, tree, scope, empty: !commit }));
      })().catch(() => {}).finally(untrack);
    },

    startChallengers(holder, search, task, launch, profiles, baseCommit) {
      const run = holder.run;
      const prefix = adapter.prefixFor(run);
      const launchKey = `${searchKey(holder, search)}:${launch}`;
      const controller = new AbortController();
      const untrack = track(searchKey(holder, search), controller);
      challengerControllers.set(launchKey, controller);

      void (async () => {
        const prepared: { profile: TeamModelProfile; cwd: string }[] = [];
        const cleanupPrepared = async (extraPath?: string) => {
          if (run.replay) return;
          for (const item of prepared) await rm(item.cwd, { recursive: true, force: true }).catch(() => {});
          if (extraPath) await rm(extraPath, { recursive: true, force: true }).catch(() => {});
        };
        try {
          for (const profile of profiles) {
            if (controller.signal.aborted || adapter.closed) break;
            const dirId = randomUUID();
            const candidatePath = join(run.workspace, "..", "members", dirId);
            try {
              const cwd = run.replay
                ? run.workspace
                : await prepareMemberWorkspace(run.workspace, dirId, baseCommit, prefix, controller.signal);
              if (controller.signal.aborted || adapter.closed) {
                if (!run.replay) await rm(cwd, { recursive: true, force: true }).catch(() => {});
                break;
              }
              prepared.push({ profile, cwd });
            } catch {
              if (!run.replay) await rm(candidatePath, { recursive: true, force: true }).catch(() => {});
            }
          }
          if (controller.signal.aborted || adapter.closed) {
            await cleanupPrepared();
            return;
          }
          await adapter.enqueue(run.id, () => {
            if (adapter.closed || controller.signal.aborted) {
              void cleanupPrepared();
              return;
            }
            const challengers: { memberId: string; profileId: string }[] = [];
            const allowed = adapter.runtime().challengerProfiles(run, task);
            for (const item of prepared) {
              const profile = allowed.find(profile => profile.id === item.profile.id);
              if (!profile) {
                if (!run.replay) void rm(item.cwd, { recursive: true, force: true }).catch(() => {});
                continue;
              }
              try {
                if (!run.replay) adapter.assertRunPath(holder, item.cwd);
                const member = adapter.newMember(run, "implementer", item.cwd, baseCommit, task.id, undefined, profile);
                run.members.push(member);
                challengers.push({ memberId: member.memberId, profileId: item.profile.id });
              } catch {
                if (!run.replay) void rm(item.cwd, { recursive: true, force: true }).catch(() => {});
              }
            }
            adapter.runtime().dispatchEvent(holder, search.id, { kind: "started", launch, challengers });
          });
        } finally {
          untrack();
          if (challengerControllers.get(launchKey) === controller) challengerControllers.delete(launchKey);
        }
      })().catch(() => {});
    },

    cancelChallengerLaunch(holder, search, launch) {
      const key = `${searchKey(holder, search)}:${launch}`;
      challengerControllers.get(key)?.abort();
      challengerControllers.delete(key);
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
