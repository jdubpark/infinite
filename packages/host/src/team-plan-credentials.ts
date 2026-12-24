import { LaunchHeldError } from "./host-load.js";
import { credentialClass, CredentialRefusal } from "./sprites/guest-credentials.js";
import { ownerSteering, type TeamMember, type TeamRun } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Config } from "./types.js";

export function spriteLaunchFailure(error: unknown): never {
  if (error instanceof TeamError || error instanceof LaunchHeldError) throw error;
  const detail = error instanceof Error ? error.message.slice(0, 300) : "unknown error";
  throw new TeamError(409, "sprite-launch-failed", `The member's Sprite could not launch: ${detail}`);
}

const marker = (cls: string) => `[withheld by the host: matched the ${cls} credential pattern]`;

function scrub<T>(value: T): T {
  if (typeof value === "string") {
    const cls = credentialClass(value);
    return (cls ? marker(cls) : value) as T;
  }
  if (Array.isArray(value)) {
    const items = value.map(scrub);
    return (items.some((item, index) => item !== value[index]) ? items : value) as T;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value), next = entries.map(([, child]) => scrub(child));
    return (next.some((child, index) => child !== entries[index]![1]) ? Object.fromEntries(entries.map(([key], index) => [key, next[index]])) : value) as T;
  }
  return value;
}

export function withheldPlannerValue(text?: string): string | undefined {
  return text === undefined ? undefined : scrub(text);
}

export function withheldPlannerText(run: TeamRun, role?: TeamMember["role"]): TeamRun {
  const changes: Partial<TeamRun> = {};
  const set = <K extends keyof TeamRun>(key: K, value: TeamRun[K]) => { if (value !== run[key]) (changes as Record<string, unknown>)[key] = value; };
  set("continuations", scrub(run.continuations));
  set("discovery", scrub(run.discovery));
  if (run.titleSource === "brief") set("title", scrub(run.title));
  if (role === "project-manager") {
    set("tasks", scrub(run.tasks));
    set("brief", scrub(run.brief));
  }
  const members = run.members.map(member => {
    const taskId = scrub(member.taskId), report = member.role === "project-manager" ? scrub(member.report) : member.report;
    return taskId === member.taskId && report === member.report ? member : { ...member, taskId, report };
  });
  if (members.some((member, index) => member !== run.members[index])) changes.members = members;
  const steering = run.steering.map(item => item.source === "coordinator" ? { ...item, text: scrub(item.text) } : item);
  if (steering.some((item, index) => item.text !== run.steering[index]!.text)) changes.steering = steering;
  const decisions = run.decisions.map(decision => {
    const question = scrub(decision.question), options = scrub(decision.options);
    const answer = decision.answeredBy === "coordinator" ? scrub(decision.answer) : decision.answer;
    return question === decision.question && options === decision.options && answer === decision.answer ? decision : { ...decision, question, options, answer };
  });
  if (decisions.some((decision, index) => decision !== run.decisions[index])) changes.decisions = decisions;
  return Object.keys(changes).length === 0 ? run : { ...run, ...changes };
}

export class PlanCredentialRefusal extends TeamError {
  constructor(message: string, readonly memberId: string) { super(409, "plan-credential-refused", message); }
}

const PLANNER_ROLES: readonly TeamMember["role"][] = ["implementer", "integrator", "reviewer", "scout", "intent-checker"];

function leafClasses(value: unknown): string[] {
  if (typeof value === "string") return [credentialClass(value)].filter((cls): cls is string => cls !== undefined);
  if (Array.isArray(value)) return value.flatMap(leafClasses);
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([key, child]) => [...leafClasses(key), ...leafClasses(child)]);
  return [];
}

type Place = { location: string; value: unknown };

function numbered(label: string, items: readonly unknown[]): Place[] {
  return items.map((value, index) => ({ location: `${label} ${index + 1} of ${items.length}`, value }));
}

function planPlaces(run: TeamRun, role: TeamMember["role"]): Place[] {
  if (role === "implementer" || role === "integrator" || role === "reviewer")
    return [...numbered("task", run.tasks), { location: "the plan brief", value: run.brief }];
  const current = run.members.filter(member => member.role === "project-manager" && member.revision === run.revision);
  if (role === "intent-checker") {
    const report = current.filter(member => member.report?.kind === "plan").at(-1)?.report;
    return report?.kind !== "plan" ? [] : [...numbered("task", report.tasks), { location: "the plan brief", value: report.brief },
      { location: "the plan summary", value: report.summary }, { location: "the plan verification", value: report.verification }];
  }
  const discovery = run.discovery?.revision === run.revision ? run.discovery : undefined;
  const places: Place[] = [...numbered("discovery task", discovery?.tasks ?? []), { location: "the discovery request", value: discovery?.summary }];
  const reads = current.flatMap(member => member.report?.kind === "read" ? member.report.phases.flatMap(phase => phase.steps) : []);
  for (const member of current) {
    const report = member.report;
    if (report?.kind === "explore") places.push(...numbered("discovery task", report.tasks), { location: "the project manager's report", value: report.summary });
    if (report?.kind === "read") places.push({ location: "the project manager's report", value: report.summary });
  }
  return [...places, ...numbered("read step", reads)];
}

function ownerTextMatches(run: TeamRun, member: TeamMember, projectContext: { text?: string }, config: Config): boolean {
  const overrides = member.role === "intent-checker" ? undefined : config.sprites?.members?.setup;
  const override = overrides && Object.hasOwn(overrides, run.projectId) ? overrides[run.projectId] : undefined;
  const owner = {
    objective: run.objective,
    steering: run.steering.filter(ownerSteering).map(item => item.text),
    answers: run.decisions.filter(decision => decision.answeredBy === "owner").map(decision => decision.answer),
    goal: run.goal,
    linear: run.linear,
    title: run.titleSource === "brief" ? undefined : run.title,
    projectContext: projectContext.text,
    project: run.handoff?.project ?? config.projects.find(project => project.id === run.projectId)?.team,
    override,
  };
  return leafClasses(owner).length > 0;
}

export function plannerCredentialRefusal(error: unknown, run: TeamRun, member: TeamMember, projectContext: { text?: string }, config: Config): unknown {
  if (!(error instanceof CredentialRefusal) || !PLANNER_ROLES.includes(member.role)) return error;
  if (ownerTextMatches(run, member, projectContext, config)) return error;
  const found = planPlaces(run, member.role).map(place => ({ location: place.location, classes: leafClasses(place.value) })).filter(place => place.classes.length > 0);
  const place = found.find(item => item.classes.includes(error.cls)) ?? found[0];
  if (!place) return error;
  const cls = place.classes.includes(error.cls) ? error.cls : place.classes[0]!;
  return new PlanCredentialRefusal(`The ${member.role}'s Sprite launch was refused because ${place.location} in the plan matched the ${cls} credential pattern. ` +
    "The host sent nothing to the Sprite. Rewrite the plan so that it describes credential-shaped test data, such as a key header or an access token, in words, " +
    "and have the test build that data at run time from parts.", member.memberId);
}
