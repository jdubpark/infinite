import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createMissionSchema, missionExtendSchema, type Board, type BoardItem, type Mission } from "./mission-types.js";
import type { MissionProgressPage } from "./mission-progress.js";
import type { ProjectGroup, ProjectGroupList } from "./project-group-types.js";
import type { TeamRun } from "./team-types.js";
import { recommendationLine } from "./question-recommendation.js";
import type { ClientApi as Api } from "./client-api.js";
import { boundTeamProject } from "./team-cli.js";
import { assertOnlyOptions, confirmed } from "./goal-cli.js";
import { teamWatchFrame } from "./team-watch.js";
import { runMissionWatch } from "./mission-watch.js";
import { tryLaunchBoardTui } from "./tui-bridge.js";

type ClientConfig = { origin: string; token: string };
type Options = Record<string, string | boolean>;
const safe = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
const short = (value: unknown, max: number) => {
  const text = safe(value);
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
};
const age = (updatedAt: string, now: number) => {
  const elapsed = Math.max(0, now - Date.parse(updatedAt));
  if (!Number.isFinite(elapsed)) return "";
  const minutes = Math.floor(elapsed / 60_000);
  return minutes < 1 ? "now" : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
};
const boardColumns: BoardItem["column"][] = ["needs-input", "working", "review"];

export function orderedBoardItems(board: Board): BoardItem[] {
  return boardColumns.flatMap(column => board.items.filter(item => item.column === column));
}

export function boardItemIdentity(item: BoardItem | undefined): string | undefined {
  return item ? `${item.kind}:${item.id}` : undefined;
}

export function reconcileBoardCursor(board: Board, previous: BoardItem | undefined, fallbackIndex = 0): number {
  const rows = orderedBoardItems(board);
  const previousIdentity = boardItemIdentity(previous);
  const preserved = previousIdentity ? rows.findIndex(item => boardItemIdentity(item) === previousIdentity) : -1;
  return preserved >= 0 ? preserved : Math.min(Math.max(fallbackIndex, 0), Math.max(0, rows.length - 1));
}

type MissionCreateRequest = { requestId: string; groupId: string; objective: string };
type MissionSubmissionResult =
  | { kind: "started"; mission: Mission }
  | { kind: "in-flight" }
  | { kind: "uncertain" }
  | { kind: "refused"; message: string };

export class MissionSubmitter {
  private pending?: MissionCreateRequest;
  private inFlight = false;

  constructor(private readonly api: Api) {}

  get hasPending() { return this.pending !== undefined; }

  async submit(groupId: string, objective: string): Promise<MissionSubmissionResult> {
    if (this.inFlight) return { kind: "in-flight" };
    this.pending ??= { requestId: randomUUID(), groupId, objective };
    this.inFlight = true;
    try {
      const mission = await this.api.json<Mission>("/missions", this.pending);
      this.pending = undefined;
      return { kind: "started", mission };
    } catch (error) {
      const status = (error as { status?: unknown })?.status;
      if (typeof status === "number" && status >= 400 && status < 500) {
        this.pending = undefined;
        return { kind: "refused", message: safe((error as Error).message) || "The host refused the mission request." };
      }
      return { kind: "uncertain" };
    } finally {
      this.inFlight = false;
    }
  }
}

export type PinnedMissionAnswer = { missionId: string; decisionId: string; revision: number };

export function pinOpenMissionDecision(mission: Mission): PinnedMissionAnswer | undefined {
  const decision = openDecision(mission.decisions);
  return decision ? { missionId: mission.id, decisionId: decision.id, revision: mission.revision } : undefined;
}

export async function answerPinnedMissionDecision(
  api: Api,
  pin: PinnedMissionAnswer,
  text: string,
  stillSelected: () => boolean = () => true,
  requestId: string = randomUUID(),
): Promise<"answered" | "stale"> {
  const latest = await api.json<Mission>(`/missions/${pin.missionId}`);
  if (!stillSelected()) return "stale";
  const decision = latest.decisions.find(item => item.id === pin.decisionId);
  if (!decision || decision.answer) return "stale";
  await api.json(`/missions/${pin.missionId}/answer/${pin.decisionId}`, {
    requestId, revision: pin.revision, text,
  });
  return "answered";
}

export type BoardInputToken = { type: "key"; key: "up" | "down" | "tab" | "enter" | "backspace" | "interrupt" } | { type: "text"; text: string; pasted: boolean };

export function createBoardInputParser() {
  let pending = "", inPaste = false;
  const framedSequences = ["\u001b[200~", "\u001b[201~", "\u001b[A", "\u001bOA", "\u001b[B", "\u001bOB"];
  return (input: string | Buffer): BoardInputToken[] => {
    const source = pending + String(input);
    pending = "";
    if (!inPaste && (source === "\r" || source === "\n" || source === "\r\n")) return [{ type: "key", key: "enter" }];
    if (!inPaste && source === "\t") return [{ type: "key", key: "tab" }];
    if (!inPaste && (source === "\u007f" || source === "\b")) return [{ type: "key", key: "backspace" }];
    const tokens: BoardInputToken[] = [];
    let text = "";
    const flush = () => { if (text) tokens.push({ type: "text", text, pasted: inPaste }); text = ""; };
    for (let i = 0; i < source.length;) {
      const remainder = source.slice(i);
      if (inPaste && remainder.startsWith("\u001b[201~")) { flush(); inPaste = false; i += 6; continue; }
      if (!inPaste && remainder.startsWith("\u001b[200~")) { flush(); inPaste = true; i += 6; continue; }
      if (framedSequences.some(sequence => remainder.length < sequence.length && sequence.startsWith(remainder))) { pending = remainder; break; }
      const arrow = !inPaste ? /^(?:\u001b\[A|\u001bOA|\u001b\[B|\u001bOB)/.exec(remainder)?.[0] : undefined;
      if (arrow) {
        flush(); tokens.push({ type: "key", key: arrow.endsWith("A") ? "up" : "down" }); i += arrow.length; continue;
      }
      if (source[i] === "\u001b") {
        flush();
        const escape = /^\u001b(?:\[[0-?]*[ -/]*[@-~]|O.)/.exec(remainder)?.[0];
        i += escape?.length ?? 1;
        continue;
      }
      const char = source[i]!;
      if (!inPaste && char === "\u0003") { flush(); tokens.push({ type: "key", key: "interrupt" }); i++; continue; }
      if (char === "\r" || char === "\n" || char === "\t") {
        text += " ";
        i += char === "\r" && source[i + 1] === "\n" ? 2 : 1;
        continue;
      }
      if (char === "\u007f" || char === "\b") { i++; continue; }
      if (char >= " ") text += char;
      i++;
    }
    flush();
    return tokens;
  };
}

export function appendBoardComposer(composer: string, text: string): string {
  return composer + text;
}

function groupHoldsCheckout(group: ProjectGroup, projectId: string): boolean {
  return group.repos.some(repo => repo.projectId === projectId || repo.checkouts.some(checkout => checkout.projectId === projectId));
}

export type MissionProjectTarget = { group: ProjectGroup; checkout?: string };

export function resolveMissionProject(
  groups: ProjectGroupList,
  explicitId: string | undefined,
  currentDirectory: string,
  binding: (directory: string) => string | undefined,
): MissionProjectTarget {
  if (explicitId !== undefined) {
    if (!explicitId.trim()) throw new Error("The project ID is empty. Give an ID, or leave it out to use the project of this directory.");
    const group = groups.groups.find(item => item.id === explicitId);
    if (group) return { group };
    const holder = groups.groups.find(item => groupHoldsCheckout(item, explicitId));
    if (!holder) throw new Error(`Unknown project ID: ${explicitId}`);
    return { group: holder, checkout: explicitId };
  }
  const projectId = binding(currentDirectory);
  if (!projectId) throw new Error("No repository project is bound to this directory. Run infinite repo init or use --project ID.");
  const holder = groups.groups.find(item => item.id === projectId || groupHoldsCheckout(item, projectId));
  if (!holder) throw new Error("The current repository is not in an available project. Run infinite projects and select a project with --project ID.");
  return groupHoldsCheckout(holder, projectId) ? { group: holder, checkout: projectId } : { group: holder };
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function projectsLines(list: ProjectGroupList, syncOf: (projectId: string) => string | undefined = () => undefined): string[] {
  const lines: string[] = [];
  const suffix = (projectId: string) => {
    const sync = syncOf(projectId);
    return sync ? `  · ${sync}` : "";
  };
  const renderGroup = (group: ProjectGroup) => {
    lines.push(`${group.id}  ${safe(group.name)}${group.kind === "implicit" ? "  (single-repo)" : ""}`);
    for (const repo of group.repos) {
      if (repo.checkouts.length <= 1) {
        lines.push(`  ${repo.projectId}  ${safe(repo.name)}${suffix(repo.projectId)}`);
        continue;
      }
      lines.push(`  ${safe(repo.name)}  (${repo.checkouts.length} checkouts)`);
      for (const checkout of repo.checkouts) {
        lines.push(`    ${checkout.projectId}  ${safe(checkout.name)}${checkout.primary ? "  · primary" : ""}${suffix(checkout.projectId)}`);
      }
    }
  };
  const visible = list.groups.filter(group => !group.hidden);
  const hidden = list.groups.filter(group => group.hidden);
  visible.forEach(renderGroup);
  if (hidden.length) {
    lines.push("", "Hidden");
    hidden.forEach(renderGroup);
  }
  if (list.suggestions.length) {
    lines.push("", "Suggested groups (accept with the command shown):");
    for (const suggestion of list.suggestions) {
      const command = ["infinite projects group", shellQuote(suggestion.name), ...suggestion.repos.map(shellQuote)].join(" ");
      lines.push(`${safe(suggestion.name)}  (${suggestion.reason})`, `  ${command}`);
    }
  }
  if (!list.groups.length && !list.suggestions.length) lines.push("No projects are enrolled.");
  return lines;
}

export function boardLines(
  board: Board,
  projects: ProjectGroup[],
  selectedIndex: number,
  targetProjectId: string,
  composer: string,
  width: number,
  now = Date.now(),
): string[] {
  const selectedProject = projects.find(project => project.id === targetProjectId);
  const columns = Math.max(2, Number.isFinite(width) && width > 0 ? Math.floor(width) : process.stdout.columns || 80);
  const items = board.items;
  const selectedIdentity = boardItemIdentity(orderedBoardItems(board)[selectedIndex]);
  const sections: { column: BoardItem["column"]; title: string; subtitle: string }[] = [
    { column: "needs-input", title: "Needs input", subtitle: "Waiting on your decision or a blocker needs attention" },
    { column: "working", title: "Working", subtitle: "Missions and teams making progress" },
    { column: "review", title: "Ready for review", subtitle: "Completed work waiting for your review" },
  ];
  const lines: string[] = [];
  for (const section of sections) {
    lines.push(section.title, `\x1b[2m${section.subtitle}\x1b[0m`);
    const rows = items.filter(item => item.column === section.column);
    if (!rows.length) lines.push("  Nothing here");
    for (const item of rows) {
      const progress = item.kind === "mission" && item.subtasks
        ? `${Math.max(0, item.subtasks.done)}/${Math.max(0, item.subtasks.total)}`
        : "";
      const ageText = short(age(item.updatedAt, now) || "?", columns - 1);
      const contentWidth = columns - ageText.length - 1;
      const fields = [safe(item.title), safe(item.projectName), progress, safe(item.detail)];
      const content = () => fields.filter(Boolean).join("  ");
      const shrinkOrder = [3, 0, 1, 2];
      while (content().length > contentWidth) {
        const index = shrinkOrder.find(candidate => fields[candidate]!.length > 1)
          ?? shrinkOrder.find(candidate => fields[candidate]!.length > 0);
        if (index === undefined) break;
        fields[index] = fields[index]!.length > 1 ? short(fields[index]!, fields[index]!.length - 1) : "";
      }
      const text = content();
      const progressText = progress && fields[2] ? `\x1b[2m${fields[2]}\x1b[0m` : "";
      const displayed = fields.map((field, index) => index === 2 && progressText ? progressText : field).filter(Boolean).join("  ");
      const padding = " ".repeat(Math.max(0, contentWidth - text.length));
      const row = ` ${displayed}${padding}${ageText}`;
      const selected = boardItemIdentity(item) === selectedIdentity;
      lines.push(selected ? `\x1b[7m${row}\x1b[0m` : row);
    }
    lines.push("");
  }
  const ended = items.filter(item => item.column === "ended").length;
  lines.push(`Ended ${ended} (collapsed)`);
  lines.push("─".repeat(Math.max(8, columns)));
  lines.push(`❯ ${composer || "describe a task for a new mission"}`);
  lines.push(`  Project: ${selectedProject?.name ?? "Choose a project"}  · Tab changes project  · ↑/↓ select  · a answer  · q quit`);
  return lines;
}

function boardItem(board: Board, index: number) {
  const rows = orderedBoardItems(board);
  return rows[Math.min(Math.max(index, 0), Math.max(0, rows.length - 1))];
}
function openDecision(decisions: { id: string; question?: string; answer?: string }[] = []) {
  return decisions.find(decision => !decision.answer);
}

async function answerSelected(
  item: BoardItem,
  api: Api,
  text: string,
  pinnedMission?: PinnedMissionAnswer,
  stillSelected: () => boolean = () => true,
  requestId: string = randomUUID(),
): Promise<"answered" | "stale" | undefined> {
  if (item.kind === "mission") {
    if (!pinnedMission || pinnedMission.missionId !== item.id) throw new Error("The selected row changed. Review the latest state before answering.");
    return answerPinnedMissionDecision(api, pinnedMission, text, stillSelected, requestId);
  }
  if (item.kind === "team") {
    const team = await api.json<TeamRun>(`/teams/${item.id}`);
    if (!stillSelected()) throw new Error("The selected row changed. Review the latest state before answering.");
    const decision = openDecision(team.decisions);
    if (!decision) throw new Error("The selected team has no open decision.");
    await api.json(`/teams/${item.id}/decisions/${decision.id}/answer`, { requestId, revision: team.revision, text });
    return undefined;
  }
  throw new Error("Goals cannot be answered from this board.");
}

async function openItem(item: BoardItem, api: Api, config: ClientConfig, configPath: string) {
  if (item.kind === "mission") {
    if (process.stdout.isTTY && process.stdin.isTTY) {
      await runMissionWatch(api, item.id);
      return;
    }
    const mission = await api.json<Mission>(`/missions/${item.id}`);
    const lines = [`${mission.title}  ${mission.id}`, `${mission.groupName}  · ${mission.status}  · revision ${mission.revision}`];
    if (mission.reason) lines.push(`Reason: ${safe(mission.reason)}`);
    lines.push("", safe(mission.objective));
    const decisions = mission.decisions.filter(decision => !decision.answer);
    if (decisions.length) {
      lines.push("", "Open decisions");
      for (const decision of decisions) {
        lines.push(`  ${decision.id}  ${safe(decision.question)}`);
        if (decision.recommendation) lines.push(`    ${safe(recommendationLine(decision.recommendation))}`);
      }
    }
    if (mission.subtasks.length) {
      lines.push("", "Subtasks");
      for (const task of mission.subtasks) lines.push(`  ${task.title}  ${task.repoProjectId}  ${task.status}${task.teamId ? `  infinite team watch ${task.teamId}` : ""}`);
    }
    console.log(lines.join("\n"));
    return;
  }
  if (item.kind === "team") {
    const { handleTeamClientCommand } = await import("./team-cli.js");
    await handleTeamClientCommand("team", ["watch", item.id], {}, config, api, configPath, ["team", "watch", item.id]);
  } else {
    console.log(`${item.title}  ${item.id}\n${item.status}  · ${item.projectName}\n${item.detail}`);
  }
}

function formatMissionProgress(page: MissionProgressPage): string {
  const { mission, subtasks } = page.snapshot;
  const lines = [`${safe(mission.title)}  ${safe(mission.id)}  ·  ${safe(mission.status)}  ·  revision ${mission.revision}`];
  if (page.resync.required) lines.push(`Current snapshot (${safe(page.resync.reason)})`);
  else lines.push(`Retained observations since your cursor: ${page.observations.length}`);
  if (mission.coordinator) lines.push(`Coordinator  ${safe(mission.coordinator.recordedStatus)}  ·  worker ${safe(mission.coordinator.workerStatus)}`);
  for (const subtask of subtasks) {
    const { child } = subtask;
    lines.push(`${safe(subtask.title)}  ·  ${safe(subtask.status)}  ·  ${child.kind === "linked" ? safe(child.runId) : child.kind}`);
    if (child.kind !== "linked") continue;
    for (const member of child.assignments)
      lines.push(`  ${safe(member.role)} ${safe(member.taskId)}  ${safe(member.recordedStatus)}  ·  worker ${safe(member.workerStatus)}`);
    for (const check of child.checks)
      lines.push(`  Check  ${safe(check.status)}${check.headCommit ? ` at ${safe(check.headCommit)}` : ""}`);
    if (child.assignmentsTruncated || child.checksTruncated) lines.push("  Additional assignments or checks are available in the team record.");
  }
  lines.push(`Cursor  ${safe(page.cursor)}`);
  return lines.join("\n");
}

export async function handleBoardClientCommand(
  command: "projects" | "start" | "mission" | "board",
  positional: string[], options: Options, config: ClientConfig, api: Api, configPath: string,
): Promise<boolean> {
  if (command === "projects") {
    const [action, ...args] = positional;
    const usage = "Usage: infinite projects [group NAME REPO_ID... | rename ID NAME | hide ID | show ID | primary ID CHECKOUT_ID]";
    const print = (group: ProjectGroup) => console.log(`${group.name}  ${group.id}`);
    const edit = async (id: string, change: Record<string, unknown>) => {
      const current = await api.json<ProjectGroup>(`/project-groups/${encodeURIComponent(id)}`);
      const body = { requestId: randomUUID(), revision: current.revision, ...change };
      const updated = await api.json<ProjectGroup>(`/project-groups/${encodeURIComponent(current.id)}`, body, undefined, undefined, "PUT");
      print(updated);
      return true;
    };
    if (action === "group" && args.length >= 2) {
      const group = await api.json<ProjectGroup>("/project-groups", { requestId: randomUUID(), name: args[0], repos: args.slice(1) });
      print(group);
      return true;
    }
    if (action === "rename" && args.length === 2) return edit(args[0]!, { name: args[1] });
    if (action === "hide" && args.length === 1) return edit(args[0]!, { hidden: true });
    if (action === "show" && args.length === 1) return edit(args[0]!, { hidden: false });
    if (action === "primary" && args.length === 2) return edit(args[0]!, { primary: [args[1]] });
    throw new Error(usage);
  }
  if (command === "start") {
    const projectFlag = options["--project"] === undefined ? undefined : String(options["--project"]);
    const objective = positional.join(" ").trim();
    const usage = 'Usage: infinite start [--project ID] [--minutes N] "task"';
    if (!objective) throw new Error(usage);
    assertOnlyOptions(options, ["--project", "--minutes"], usage);
    const minutes = options["--minutes"] === undefined ? undefined : createMissionSchema.shape.maxMinutes.safeParse(Number(options["--minutes"]));
    if (minutes?.success === false) throw new Error("Give --minutes as a whole number from 5 to 1440.");
    const groups = await api.json<ProjectGroupList>("/project-groups");
    const target = resolveMissionProject(groups, projectFlag, process.cwd(), directory => boundTeamProject(config, configPath, directory));
    const body = { requestId: randomUUID(), groupId: target.group.id, objective, ...(minutes ? { maxMinutes: minutes.data } : {}), ...(target.checkout ? { checkouts: [target.checkout] } : {}) };
    const mission = await confirmed(api.json<Mission>("/missions", body), `infinite mission status ${body.requestId} --json`);
    console.log(`Started mission ${mission.id} in ${target.group.name}.\nFollow it with infinite board.`);
    return true;
  }
  if (command === "mission") {
    const [action, id, argument, ...rest] = positional;
    const usage = "Usage: infinite mission status ID | progress ID [--after CURSOR] [--json] | watch ID [--board] [--json] | answer ID DECISION_ID TEXT | steer ID TEXT | pause|resume|cancel ID | extend ID MINUTES";
    if (!action || !id) throw new Error(usage);
    assertOnlyOptions(options, action === "status" ? ["--json"] : action === "progress" ? ["--json", "--after"] : action === "watch" ? ["--board", "--json", "--no-mouse"] : [], usage);
    if (action === "watch") {
      if (argument || rest.length) throw new Error("Usage: infinite mission watch ID [--board] [--json]");
      await runMissionWatch(api, id, {
        json: Boolean(options["--json"]),
        ...(options["--board"] ? { initialState: { showMissionBoard: true } } : {}),
        config,
        configPath,
        noMouse: Boolean(options["--no-mouse"]),
      });
      return true;
    }
    if (action === "progress") {
      const after = options["--after"];
      if (argument || rest.length || (after !== undefined && (typeof after !== "string" || !after)))
        throw new Error("Usage: infinite mission progress ID [--after CURSOR] [--json]");
      const query = after ? `?cursor=${encodeURIComponent(after)}` : "";
      const page = await api.json<MissionProgressPage>(`/missions/${encodeURIComponent(id)}/progress${query}`);
      console.log(options["--json"] ? JSON.stringify(page, null, 2) : formatMissionProgress(page));
      return true;
    }
    if (action === "status") {
      if (argument || rest.length) throw new Error("Usage: infinite mission status ID");
      const mission = await api.json<Mission>(`/missions/${id}`);
      console.log(options["--json"] ? JSON.stringify(mission, null, 2) : formatMission(mission));
      return true;
    }
    const current = await api.json<Mission>(`/missions/${id}`);
    const send = (path: string, fields: object = {}) =>
      confirmed(api.json<Mission>(`/missions/${id}/${path}`, { requestId: randomUUID(), revision: current.revision, ...fields }), `infinite mission status ${id} --json`);
    if (action === "answer") {
      if (!argument || !rest.length) throw new Error("Usage: infinite mission answer ID DECISION_ID TEXT");
      await send(`answer/${argument}`, { text: rest.join(" ") });
    } else if (action === "steer") {
      const text = [argument, ...rest].filter(Boolean).join(" ");
      if (!text) throw new Error("Usage: infinite mission steer ID TEXT");
      await send("steer", { text });
    } else if (["pause", "resume", "cancel"].includes(action)) {
      if (argument || rest.length) throw new Error(`Usage: infinite mission ${action} ID`);
      await send(action);
    } else if (action === "extend") {
      const minutes = missionExtendSchema.shape.minutes.safeParse(Number(argument));
      if (rest.length || !minutes.success) throw new Error("Usage: infinite mission extend ID MINUTES. Give MINUTES as a whole number from 5 to 1440.");
      const { deadlineAt, clockStoppedAt } = await send("extend", { minutes: minutes.data });
      console.log(clockStoppedAt
        ? `Mission ${id} has ${Math.floor((Date.parse(deadlineAt) - Date.parse(clockStoppedAt)) / 60000)} minutes left. Its clock is stopped while it waits.`
        : `Mission ${id} now stops at ${safe(deadlineAt)}.`);
      return true;
    } else throw new Error("Usage: infinite mission status|progress|watch|answer|steer|pause|resume|cancel|extend ...");
    console.log(`Mission ${id} ${action} requested.`);
    return true;
  }
  if (command === "board") {
    if (positional.length) throw new Error("Usage: infinite board [--project ID]");
    await runBoard(api, config, configPath, options);
    return true;
  }
  return false;
}

function formatMission(mission: Mission) {
  const lines = [`${mission.title}  ${mission.id}`, `${mission.groupName}  · ${mission.status}  · revision ${mission.revision}`, safe(mission.objective)];
  if (mission.reason) lines.push(`Reason: ${safe(mission.reason)}`);
  for (const decision of mission.decisions.filter(item => !item.answer)) {
    lines.push(`Decision ${decision.id}: ${safe(decision.question)}`);
    if (decision.recommendation) lines.push(safe(recommendationLine(decision.recommendation)));
  }
  for (const task of mission.subtasks) lines.push(`${task.title}  ${task.repoProjectId}  ${task.status}`);
  return lines.join("\n");
}

export async function runBoard(
  api: Api,
  config: ClientConfig,
  configPath: string,
  options: Options,
  runtime?: { pollIntervalMs?: number; write?: (chunk: string) => void },
) {
  if (await tryLaunchBoardTui(api, config, configPath, options, Boolean(runtime))) return;
  const writeOut = runtime?.write ?? ((chunk: string) => { process.stdout.write(chunk); });
  const abort = new AbortController();
  const tty = Boolean(process.stdout.isTTY && process.stdin.isTTY && !options["--json"]);
  let active = true, cursor = 0, projectIndex = 0, composer = "", answerMode = false, answerPreparing = false, answerInFlight = false, notice = "", board: Board = { items: [] };
  let answerPin: { itemIdentity: string; mission?: PinnedMissionAnswer } | undefined;
  let pendingAnswer: { pin: { itemIdentity: string; mission?: PinnedMissionAnswer }; text: string; requestId: string } | undefined;
  const missionSubmitter = new MissionSubmitter(api);
  const reviewNotice = "The selected decision changed. Review the latest state before answering.";
  let openAfterBoard: BoardItem | undefined;
  let previous: string | null = null;
  const initial = await api.json<ProjectGroupList>("/project-groups", undefined, abort.signal);
  const projects = initial.groups;
  if (!projects.length) throw new Error("No projects are available. Enroll a repository with infinite repo init first.");
  const requested = options["--project"] === undefined ? undefined : String(options["--project"]);
  projectIndex = requested ? projects.findIndex(project => project.id === requested || groupHoldsCheckout(project, requested)) : 0;
  if (requested && projectIndex < 0) throw new Error(`Unknown project ID: ${requested}`);
  const target = () => projects[projectIndex]!.id;
  const visibleBoard = () => options["--project"]
    ? { ...board, items: board.items.filter(item => item.groupId === target()) }
    : board;
  const selectedItem = () => boardItem(visibleBoard(), cursor);
  const clearAnswerMode = (message?: string) => {
    answerMode = false; answerPreparing = false; answerPin = undefined; pendingAnswer = undefined; composer = "";
    if (message) notice = message;
  };
  const reconcilePinnedSelection = () => {
    if (answerInFlight) return;
    if (answerPin && boardItemIdentity(selectedItem()) !== answerPin.itemIdentity) clearAnswerMode(reviewNotice);
  };
  const validatePinnedDecision = async () => {
    if (answerInFlight || !answerMode || !answerPin?.mission) return;
    reconcilePinnedSelection();
    if (answerInFlight || !answerMode || !answerPin?.mission) return;
    const pin = answerPin;
    const missionPin = pin?.mission;
    if (!pin || !missionPin) return;
    try {
      const latest = await api.json<Mission>(`/missions/${missionPin.missionId}`, undefined, abort.signal);
      if (answerInFlight || !answerMode || answerPin !== pin) return;
      const decision = latest.decisions.find(item => item.id === missionPin.decisionId);
      if (!decision || decision.answer) clearAnswerMode(reviewNotice);
    } catch (error) {
      if (!abort.signal.aborted && !answerInFlight && answerMode && answerPin === pin) notice = `Could not verify the selected decision: ${safe((error as Error).message)}`;
    }
  };
  const beginAnswer = async () => {
    const item = selectedItem();
    if (!item) { notice = "Select a board row with an open decision first."; paint(); return; }
    const itemIdentity = boardItemIdentity(item)!;
    if (item.kind === "goal") { notice = "Goals cannot be answered from this board."; paint(); return; }
    answerPreparing = true;
    composer = "";
    pendingAnswer = undefined;
    notice = "Loading the selected decision…";
    paint();
    try {
      if (item.kind === "mission") {
        const mission = await api.json<Mission>(`/missions/${item.id}`, undefined, abort.signal);
        if (boardItemIdentity(selectedItem()) !== itemIdentity) { clearAnswerMode(reviewNotice); paint(); return; }
        const pinned = pinOpenMissionDecision(mission);
        if (!pinned) { clearAnswerMode("The selected row has no open decision. Review the latest state."); paint(); return; }
        answerPin = { itemIdentity, mission: pinned };
      } else answerPin = { itemIdentity };
      answerPreparing = false;
      answerMode = true;
      notice = "Type your answer for the selected row, then press Enter.";
      paint();
    } catch (error) {
      clearAnswerMode(safe((error as Error).message));
      paint();
    }
  };
  const paint = (now = Date.now()) => {
    const visible = visibleBoard();
    const lines = boardLines(visible, projects, cursor, target(), composer, process.stdout.columns || 80, now);
    const text = `${notice ? `${notice}\n\n` : ""}${lines.join("\n")}`;
    if (tty) writeOut(`\x1b[H\x1b[J${text}\n`);
    else if (options["--json"]) {
      const encoded = JSON.stringify(board);
      if (encoded !== previous) console.log(encoded);
      previous = encoded;
    } else {
      const frame = teamWatchFrame(previous, text, false);
      if (frame) writeOut(frame);
      previous = text;
    }
  };
  const submit = async () => {
    if (answerPreparing || answerInFlight) return;
    if (answerMode && !composer.trim()) {
      notice = "Type an answer before pressing Enter.";
      return;
    }
    if (!composer.trim()) {
      const item = boardItem(visibleBoard(), cursor);
      if (item) { openAfterBoard = item; active = false; abort.abort(); }
      return;
    }
    const text = composer.trim();
    if (answerMode) {
      const item = selectedItem();
      if (!item || !answerPin || boardItemIdentity(item) !== answerPin.itemIdentity) {
        clearAnswerMode(reviewNotice);
        return;
      }
      const submittedPin = answerPin;
      if (!pendingAnswer || pendingAnswer.pin !== submittedPin || pendingAnswer.text !== text) {
        pendingAnswer = { pin: submittedPin, text, requestId: randomUUID() };
      }
      const request = pendingAnswer;
      const isStillPinned = () => answerMode && answerPin === submittedPin && boardItemIdentity(selectedItem()) === submittedPin.itemIdentity;
      answerInFlight = true;
      let result: "answered" | "stale" | undefined;
      try {
        result = await answerSelected(item, api, request.text, submittedPin.mission, isStillPinned, request.requestId);
      } catch (error) {
        if (answerMode && answerPin === submittedPin) {
          const status = (error as { status?: unknown })?.status;
          if (typeof status === "number" && status >= 400 && status < 500) clearAnswerMode(reviewNotice);
          else notice = safe((error as Error).message);
        }
        return;
      } finally {
        answerInFlight = false;
      }
      if (!answerMode || answerPin !== submittedPin) {
        if (pendingAnswer === request) pendingAnswer = undefined;
        return;
      }
      if (result === "stale") { clearAnswerMode(reviewNotice); return; }
      notice = "Answer submitted.";
      answerMode = false;
      answerPin = undefined;
      pendingAnswer = undefined;
      composer = "";
    } else {
      const result = await missionSubmitter.submit(target(), text);
      if (result.kind === "in-flight") return;
      if (result.kind === "uncertain") {
        notice = "Delivery is unconfirmed. Press Enter to retry this exact request";
        return;
      }
      if (result.kind === "refused") {
        notice = result.message;
        return;
      }
      notice = `Started mission ${result.mission.id}.`;
      composer = "";
    }
  };
  const parseInputChunk = createBoardInputParser();
  const onData = (data: string | Buffer) => {
    for (const token of parseInputChunk(data)) {
      if (token.type === "key") {
        if (token.key === "interrupt") { active = false; abort.abort(); return; }
        if (token.key === "up") {
          if (answerInFlight) { notice = "Answer submission is in progress."; paint(); continue; }
          cursor = Math.max(0, cursor - 1); reconcilePinnedSelection(); paint(); continue;
        }
        if (token.key === "down") {
          if (answerInFlight) { notice = "Answer submission is in progress."; paint(); continue; }
          cursor = Math.min(Math.max(0, orderedBoardItems(visibleBoard()).length - 1), cursor + 1); reconcilePinnedSelection(); paint(); continue;
        }
        if (token.key === "tab") {
          if (missionSubmitter.hasPending) { notice = "Delivery is unconfirmed. Press Enter to retry this exact request"; paint(); continue; }
          if (answerInFlight) { notice = "Answer submission is in progress."; paint(); continue; }
          projectIndex = (projectIndex + 1) % projects.length; cursor = 0; reconcilePinnedSelection(); paint(); continue;
        }
        if (token.key === "enter") { void submit().then(() => paint()).catch(error => { notice = safe((error as Error).message); paint(); }); continue; }
        if (token.key === "backspace") {
          if (missionSubmitter.hasPending) notice = "Delivery is unconfirmed. Press Enter to retry this exact request";
          else if (answerInFlight) notice = "Answer submission is in progress.";
          else {
            composer = composer.slice(0, -1);
            if (pendingAnswer && pendingAnswer.text !== composer.trim()) pendingAnswer = undefined;
          }
          paint(); continue;
        }
      } else {
        const text = token.text;
        if (!token.pasted && text === "q" && !composer) { active = false; abort.abort(); return; }
        if (!token.pasted && text === "a" && !composer && !answerMode && !answerPreparing) { void beginAnswer(); continue; }
        if (missionSubmitter.hasPending) notice = "Delivery is unconfirmed. Press Enter to retry this exact request";
        else if (answerInFlight) notice = "Answer submission is in progress.";
        else {
          composer = appendBoardComposer(composer, text);
          if (pendingAnswer && pendingAnswer.text !== composer.trim()) pendingAnswer = undefined;
          notice = "";
        }
        paint();
      }
    }
  };
  const onResize = () => paint();
  const onSigint = () => { active = false; abort.abort(); };
  if (tty) {
    writeOut("\x1b[?2004h\x1b[?1049h\x1b[?25l");
    process.stdin.setRawMode(true); process.stdin.setEncoding("utf8"); process.stdin.resume();
    process.stdin.on("data", onData); process.stdout.on("resize", onResize);
  }
  process.once("SIGINT", onSigint);
  try {
    do {
      try {
        const refreshedBoard = await api.json<Board>("/board", undefined, abort.signal);
        const previousSelection = selectedItem();
        board = refreshedBoard;
        if (notice.startsWith("Update failed: ")) notice = "";
        cursor = reconcileBoardCursor(visibleBoard(), previousSelection, cursor);
        reconcilePinnedSelection();
        await validatePinnedDecision();
        paint();
      } catch (error) {
        if (abort.signal.aborted) break;
        if (!tty) throw error;
        notice = `Update failed: ${safe((error as Error).message)}. Showing last received board.`;
        paint();
      }
      if (!tty) break;
      try { await delay(runtime?.pollIntervalMs ?? 2000, undefined, { signal: abort.signal }); }
      catch { if (abort.signal.aborted) break; }
    } while (active && !abort.signal.aborted);
  } finally {
    process.off("SIGINT", onSigint);
    if (tty) {
      process.stdin.off("data", onData); process.stdout.off("resize", onResize);
      process.stdin.setRawMode(false); process.stdin.pause();
      writeOut("\x1b[?25h\x1b[?1049l\x1b[?2004l");
    }
  }
  if (openAfterBoard) {
    await openItem(openAfterBoard, api, config, configPath);
    await runBoard(api, config, configPath, options, runtime);
  }
}
