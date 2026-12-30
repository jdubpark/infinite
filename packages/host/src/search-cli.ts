import type { ClientApi } from "./client-api.js";
import type { RelayRoleBlocker, RelayRoleBlockers } from "./goal-relay-placement.js";
import { SHARED_INPUT_LIMITS } from "./schema-primitives.js";
import { teamSearchSchema, type SearchPolicy, type TeamSearch } from "./search-engine.js";
import { teamProjectSchema, type TeamProject } from "./team-types.js";

type Options = Record<string, string | boolean>;
type RelayMode = "off" | "shadow" | "auto";
type Switch = "on" | "off";
type PilotChoice = { search?: TeamSearch; relayMode?: RelayMode; goalMetrics?: Switch; mainCheck?: Switch; frozen?: string[] };
type PilotSettings = { search?: TeamSearch; optimizationRelay?: { mode: RelayMode; profile?: unknown } } & Pick<TeamProject, "objective" | "mainCheck" | "frozen">;
type Me = { teams?: { search?: number; optimizationRelay?: number; objective?: number; mainCheck?: number; frozen?: number } };
interface SearchStatus {
  projectId: string;
  policy: SearchPolicy;
  backend?: "local" | "sprite" | "unavailable";
  routing: "auto" | "off" | "shadow";
  routingConfiguredMode?: "auto" | "off" | "shadow" | null;
  routingPeriod?: { endsAt: string | null; endedAt: string | null; decisions?: number; capped?: boolean; targetDays?: number; targetDecisions?: number };
  requiredMinutes?: number | null;
  ready: boolean;
  blockedBy: string[];
  paused: boolean;
  reason: string | null;
  widened: string[];
  of: number;
  live: number;
  pending: number;
  appliedStartsNeeded?: number | null;
  results: unknown[];
  relay: { mode: RelayMode; profile: boolean };
  relayReadiness?: { staticEligible: boolean; blockedBy: string[]; goalEvidence: "required"; roleBlockers?: RelayRoleBlockers };
}

export const PILOT_OPTIONS = ["--search", "--search-start", "--search-share", "--optimization-relay", "--goal-metrics", "--main-check", "--frozen"];
export const PILOT_INIT_USAGE = "[--search off|measure|live] [--search-start after-fail|together] [--search-share N] [--optimization-relay off|shadow|auto] [--goal-metrics on|off] [--main-check on|off] [--frozen PATH,...|none]";
const USAGE = "Usage: infinite search status PROJECT [--json] | infinite search pause PROJECT | infinite search resume PROJECT";
const clean = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

export function assertPilotOptionScope(command: string, subcommand: string | undefined, options: Options): void {
  if (options["--evaluator"] !== undefined && (command !== "goal" || subcommand !== "relay")) throw new Error("--evaluator applies to infinite goal relay.");
  if (command === "repo" && subcommand === "init") return;
  const flag = PILOT_OPTIONS.find(name => options[name] !== undefined);
  if (flag) throw new Error(`${flag} applies to infinite repo init.`);
}

function requestedSwitch(options: Options, flag: string): Switch | undefined {
  const value = options[flag];
  if (value !== undefined && value !== "on" && value !== "off") throw new Error(`${flag} must be on or off.`);
  return value;
}

function requestedFrozen(value: string): string[] {
  if (value === "none") return [];
  const paths = value.split(",").map(path => path.trim());
  if (paths.includes("none") || new Set(paths).size !== paths.length || !teamProjectSchema.shape.frozen.safeParse(paths).success)
    throw new Error(`--frozen must be none alone, or 1 to ${SHARED_INPUT_LIMITS.allowedPaths} different files or folders separated by commas, such as tests/acceptance,check.mjs. Give each path relative to the repository, without "..", a glob character, or a slash at either end.`);
  return paths;
}

export function requestedPilotSettings(options: Options): PilotChoice | undefined {
  if (!PILOT_OPTIONS.some(name => options[name] !== undefined)) return undefined;
  const search: TeamSearch = {};
  if (options["--search"] !== undefined) {
    const mode = teamSearchSchema.shape.mode.safeParse(options["--search"]);
    if (!mode.success) throw new Error("--search must be off, measure, or live.");
    search.mode = mode.data;
  }
  if (options["--search-start"] !== undefined) {
    const start = teamSearchSchema.shape.start.safeParse(options["--search-start"]);
    if (!start.success) throw new Error("--search-start must be after-fail or together.");
    search.start = start.data;
  }
  if (options["--search-share"] !== undefined) {
    const share = String(options["--search-share"]);
    const parsed = teamSearchSchema.shape.share.safeParse(/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(share) ? Number(share) : NaN);
    if (!parsed.success) throw new Error("--search-share must be a number from 0 to 0.25.");
    search.share = parsed.data;
  }
  const relayMode = options["--optimization-relay"];
  if (relayMode !== undefined && relayMode !== "off" && relayMode !== "shadow" && relayMode !== "auto")
    throw new Error("--optimization-relay must be off, shadow, or auto.");
  const goalMetrics = requestedSwitch(options, "--goal-metrics"), mainCheck = requestedSwitch(options, "--main-check");
  const frozen = options["--frozen"] === undefined ? undefined : requestedFrozen(String(options["--frozen"]));
  return { ...(Object.keys(search).length ? { search } : {}), ...(relayMode ? { relayMode } : {}),
    ...(goalMetrics ? { goalMetrics } : {}), ...(mainCheck ? { mainCheck } : {}), ...(frozen ? { frozen } : {}) };
}

export function assertPilotSupport(choice: PilotChoice | undefined, me: Me): void {
  if (choice?.search && me.teams?.search !== 1) throw new Error("This host does not support Search Mode. Upgrade the host before using --search.");
  if (choice?.relayMode && me.teams?.optimizationRelay !== 1) throw new Error("This host does not support optimization relay settings. Upgrade the host before using --optimization-relay.");
  if (choice?.goalMetrics && me.teams?.objective !== 1) throw new Error("This host does not support goal metric settings. Upgrade the host before using --goal-metrics.");
  if (choice?.mainCheck && me.teams?.mainCheck !== 1) throw new Error("This host does not support the main check setting. Upgrade the host before using --main-check.");
  if (choice?.frozen && me.teams?.frozen !== 1) throw new Error("This host does not support frozen paths. Upgrade the host before using --frozen.");
}

export function pilotPolicyPatch(saved: PilotSettings | undefined, choice: PilotChoice | undefined): PilotSettings {
  return {
    ...(choice?.search ? { search: { ...saved?.search, ...choice.search } } : {}),
    ...(choice?.relayMode ? { optimizationRelay: { ...saved?.optimizationRelay, mode: choice.relayMode } } : {}),
    ...(choice?.goalMetrics ? { objective: { ...saved?.objective, prompts: choice.goalMetrics, register: choice.goalMetrics } } : {}),
    ...(choice?.mainCheck ? { mainCheck: choice.mainCheck === "on" ? { ...saved?.mainCheck } : undefined } : {}),
    ...(choice?.frozen ? { frozen: choice.frozen.length ? choice.frozen : undefined } : {}),
  };
}

export function notePilotConsequences(saved: PilotSettings | undefined, next: PilotSettings & { establishChecks?: boolean }): void {
  if (next.mainCheck && next.establishChecks) throw new Error("The main check needs configured checks, and this project has none. Add them with --check-json, or use --main-check off.");
  const changed = (["objective", "frozen"] as const).filter(key => JSON.stringify(saved?.[key]) !== JSON.stringify(next[key]));
  const names = changed.map(key => key === "objective" ? "objective settings" : "frozen paths");
  if (names.length) console.error(`This changes the project's ${names.join(" and ")}. Its active routines stop until you approve them again.`);
  if (next.mainCheck && !saved?.mainCheck)
    console.error("This turns the main check on. For a project that follows GitHub, the host then runs the configured checks through its command launcher. docs/teams.md asks for an audit of that launcher first. Until the audit is done, use --main-check off.");
}

export function enrollmentTeamSummary(team: (PilotSettings & Record<string, unknown>) | undefined): Record<string, unknown> | undefined {
  if (!team?.optimizationRelay) return team;
  return { ...team, optimizationRelay: { mode: team.optimizationRelay.mode } };
}

const relayReasons = new Map([
  ["profile-unavailable", "The project needs an owner-pinned metric profile."],
  ["approval-unavailable", "The owner has not approved the held-out results."],
  ["metric-check-unavailable", "The metric must match exactly one configured check."],
  ["objective-record", "The project needs objective prompts."],
  ["objective-register", "The project needs the objective register."],
  ["no-lineup", "The project has no configured team lineup."],
  ["author-conflict", "The host cannot confirm an independent strong reviewer."],
  ["project-context", "The host cannot separate the project context from prior work."],
  ["blackboard-history", "New teams have blackboard access. A relay requires prior cycles without that access."],
  ["coordinator-isolation", "The coordinator needs an isolated Sprite."],
  ["integrator-isolation", "The integrator needs an isolated Sprite."],
  ["worker-isolation", "The host cannot place an eligible worker pool in Sprites."],
  ["reviewer-isolation", "The approved reviewer needs an isolated Sprite."],
  ["intent-check-isolation", "The plan needs an independent intent checker in a Sprite."],
  ["checks-isolation", "The project checks must run in disposable Sprites."],
  ["setup-isolation", "The host cannot verify the project setup in a disposable Sprite."],
  ["evaluator-isolation", "The current evaluator cannot run in isolation."],
  ["delivery-isolation", "The relay cannot preserve the configured delivery workflow."],
  ["permission-isolation", "The relay cannot preserve the configured permission workflow."],
  ["isolation-unavailable", "The host could not verify worker isolation."],
]);

const roleBlockerMessages = new Map<RelayRoleBlocker, string>([
  ["provider-unsupported", "A required provider is unsupported in Sprites."],
  ["role-disabled", "The role is disabled in Sprite member settings."],
  ["project-disabled", "The project is disabled in Sprite member settings."],
  ["connectors-missing", "A required Sprite provider connector is missing."],
  ["connector-unready", "A required Sprite provider connector is not ready."],
  ["sprite-unavailable", "The Sprite service is unavailable."],
  ["golden-unavailable", "The required Sprite golden toolchain is unavailable."],
  ["profile-ineligible", "A required profile is ineligible for Sprite placement."],
  ["no-independent-checker", "No independent checker covers every possible plan author."],
  ["merge-required", "A clean cycle needs a verified merge baseline. Pull request projects keep ordinary handoffs."],
  ["source-mismatch", "Delivery needs the configured GitHub source repository and base branch."],
  ["publication-disabled", "Publishing reviewed heads is disabled."],
  ["publisher-unavailable", "The host could not authenticate the isolated GitHub publisher."],
  ["replay-ineligible", "Replay cannot use Sprite member placement."],
]);

function statusLines(status: SearchStatus): string[] {
  const { policy } = status;
  const lines = [`${clean(status.projectId)} · Search Mode ${policy.mode} · routing ${status.routing}`];
  if (status.backend === "sprite") lines.push("Each search check uses a fresh Sprite.");
  else if (status.backend === "local") lines.push("Search checks run in disposable host checkouts.");
  else if (status.backend === "unavailable") lines.push("The configured Sprite service is unavailable for search.");
  if (status.paused) lines.push(`Paused${status.reason ? ` (${clean(status.reason)})` : ""}.`);
  if (policy.mode === "off") lines.push("Search is disabled by project policy.");
  else if (status.ready && !status.paused) lines.push("Ready for eligible tasks under the saved policy.");
  else if (status.blockedBy.length) lines.push(`Blocked by ${status.blockedBy.map(clean).join(", ")}.`);
  else if (!status.ready) lines.push("Search is waiting for prerequisites.");
  lines.push(`Start ${policy.start} · max share ${policy.share * 100}% · attempts ${policy.attempts} · gate ${policy.gateMinutes} min · wait ${policy.waitMinutes} min`);
  const period = status.routingPeriod;
  if (status.routing === "shadow" && status.routingConfiguredMode === "shadow") lines.push("The saved routing policy keeps routing in shadow.");
  if (status.routing === "shadow" && period) {
    if (period.decisions !== undefined && period.targetDecisions !== undefined && !period.endedAt) {
      const remaining = Math.max(0, period.targetDecisions - period.decisions);
      lines.push(`Routing observation has ${period.decisions}${period.capped ? "+" : ""} shadow decisions (target ${period.targetDecisions}, ${remaining} remaining).`);
    }
    if (period.endsAt && !period.endedAt) lines.push(`Routing observation ends at ${clean(period.endsAt)}.`);
    else if (!period.endedAt && period.targetDays !== undefined) lines.push(`Routing observation requires at least ${period.targetDays} days and the target number of decisions.`);
  }
  if (status.requiredMinutes != null)
    lines.push(`A goal with a deadline needs at least ${status.requiredMinutes} minutes remaining for live search.`);
  lines.push(`Applied starts (last 100) ${status.of} · live ${status.live} · pending live ${status.pending}`);
  if (policy.mode === "live" && status.appliedStartsNeeded !== undefined) {
    if (status.appliedStartsNeeded === null) lines.push("More ordinary applied starts alone cannot open a live search share slot under the current share and pending reservations.");
    else if (!status.appliedStartsNeeded) lines.push("The current share permits a live search.");
    else lines.push(`The next live search share slot needs ${status.appliedStartsNeeded} more ordinary applied start${status.appliedStartsNeeded === 1 ? "" : "s"} with current pending reservations.`);
  }
  if (policy.mode !== "off") lines.push("Admission also needs an eligible goal task with an owner-pinned command check, available run capacity, and ordinary auto routing.");
  lines.push(`Widened ${status.widened.length} · rescued ${status.widened.filter(result => result === "rescued").length} · results ${status.results.length}`);
  lines.push(`Optimization relay ${status.relay.mode} · profile ${status.relay.profile ? "configured" : "missing"}`);
  if (status.relay.mode === "shadow") lines.push("Shadow records decisions without changing goal handoffs.");
  if (status.relay.mode === "auto") {
    const readiness = status.relayReadiness;
    if (readiness?.staticEligible) lines.push("The project settings allow a relay. The host checks each goal separately.");
    else if (readiness?.blockedBy.length) {
      lines.push("The host will keep the ordinary handoff.");
      for (const reason of readiness.blockedBy) {
        lines.push(`  ${relayReasons.get(reason) ?? clean(reason)}`);
        const role = reason === "delivery-isolation" ? "delivery" : reason === "reviewer-isolation" ? "reviewer" : reason === "intent-check-isolation" ? "intent-checker" : undefined;
        for (const blocker of role ? readiness.roleBlockers?.[role] ?? [] : []) {
          const message = roleBlockerMessages.get(blocker);
          if (message) lines.push(`    ${message}`);
        }
      }
    }
    lines.push("Auto relay requires an eligible new goal, verified calibration, held-out approval, and reviewed goal history.");
  }
  return lines;
}

export async function notePilotEnrollment(choice: PilotChoice | undefined, projectId: string, api: ClientApi): Promise<void> {
  if (!choice?.search && !choice?.relayMode) return;
  try {
    const status = await api.json<SearchStatus>(`/search/projects/${projectId}`);
    for (const line of statusLines(status)) console.error(line);
  } catch {
    console.error(`Policy saved. Check effective readiness with infinite search status ${projectId}.`);
  }
}

export async function handleSearchClientCommand(positional: string[], options: Options, api: ClientApi): Promise<boolean> {
  const [verb, projectId] = positional;
  if (positional.length !== 2 || !["status", "pause", "resume"].includes(verb) || !/^[a-z0-9-]{1,80}$/.test(projectId)) throw new Error(USAGE);
  const unsupported = Object.keys(options).filter(flag => flag !== "--client-config" && flag !== "--json");
  if (unsupported.length) throw new Error(`${unsupported.join(", ")} cannot be used with infinite search.`);
  const me = await api.json<Me>("/me");
  if (me.teams?.search !== 1) throw new Error("This host does not support Search Mode controls. Upgrade the host first.");
  const endpoint = `/search/projects/${projectId}`;
  const status = verb === "status" ? await api.json<SearchStatus>(endpoint) : await api.json<SearchStatus>(`${endpoint}/${verb}`, {});
  if (options["--json"]) console.log(JSON.stringify(status, null, 2));
  else for (const line of statusLines(status)) console.log(line);
  return true;
}
