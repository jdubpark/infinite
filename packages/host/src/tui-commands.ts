import type { TuiCommandSpec, TuiHostSnapshot, TuiTaskFilter, TuiTaskItem } from "./tui-types.js";

function command(
  name: string,
  takesArg: TuiCommandSpec["takesArg"],
  usage: string,
  summary: string,
  aliases?: readonly string[],
): TuiCommandSpec {
  return aliases ? { name, takesArg, usage, summary, aliases } : { name, takesArg, usage, summary };
}

export const TUI_COMMANDS: readonly TuiCommandSpec[] = [
  command("new", "optional", "/new [mission|ask|team|goal|session]", "Switch to new-task composer (optionally setting launch mode)"),
  command("mission", "required", "/mission <objective>", "Start a mission in the selected project", ["start"]),
  command("ask", "required", "/ask <question>", "Start a read-only answer mission across the project"),
  command("team", "required", "/team [--provider P] <objective>", "Start an autonomous repository team run"),
  command("goal", "required", "/goal <objective>", "Start a multi-cycle product goal"),
  command("session", "optional", "/session [provider] [--account id] [--instance id] [prompt]", "Launch an interactive cloud provider session"),
  command("tasks", "optional", "/tasks [all|needs-input|working|review|sessions|ended]", "Browse and focus missions, teams, goals, and sessions", ["list", "ls"]),
  command("inbox", "none", "/inbox", "Open pending decisions and prompts needing your input", ["decisions"]),
  command("project", "optional", "/project [id-or-name]", "Switch the target project or checkout", ["projects"]),
  command("mode", "optional", "/mode [mission|ask|team|goal|session]", "Switch what Enter launches in new-task mode"),
  command("provider", "optional", "/provider [claude|codex|antigravity|opencode|grok]", "Select provider for session or single-provider team launches"),
  command("focus", "required", "/focus <id-or-title>", "Focus a mission, team, goal, or session"),
  command("status", "none", "/status", "Show detailed status of the focused task"),
  command("answer", "required", "/answer <option-# or text>", "Answer the open question or prompt on the focused task"),
  command("steer", "required", "/steer <in-turn instruction>", "Send or enqueue an immediate in-turn steering follow-up"),
  command("switch", "required", "/switch <provider> [accountOrInstance] [--model M] [--effort E]", "Switch provider or authorized subscription account on the current thread"),
  command("model", "required", "/model <model-id>", "Switch model on the current thread"),
  command("effort", "required", "/effort <low|medium|high|xhigh>", "Set reasoning effort on the current thread"),
  command("sprite", "optional", "/sprite [status|on|sleep|wake]", "Toggle solo Sprite sandbox mode, inspect Sprite budget, or sleep/wake active Sprite"),
  command("move", "required", "/move <cloud|laptop|sprite>", "Move current thread and dirty Git state to cloud, laptop, or Sprite"),
  command("queue", "optional", "/queue [list|rm <n>|promote <n>|<follow-up text>]", "Queue a next-turn follow-up or manage queued follow-ups"),
  command("pause", "optional", "/pause [id]", "Pause the focused or named task"),
  command("resume", "optional", "/resume [id]", "Resume the focused or named task"),
  command("cancel", "optional", "/cancel [id]", "Cancel or stop the focused or named task"),
  command("continue", "optional", "/continue [direction]", "Continue a safe blocked team run"),
  command("extend", "required", "/extend <minutes|Nh|Nm>", "Extend working time on a mission or goal"),
  command("watch", "none", "/watch", "Open full-screen live watch for the focused mission, team, or goal"),
  command("logs", "none", "/logs", "Open review logs for the focused team"),
  command("board", "none", "/board", "Open blackboard entries for a focused team, or the owner board"),
  command("swarm", "optional", "/swarm [board]", "Toggle full-screen 3-pane Swarm terminal board (or print summary)", ["hive"]),
  command("side", "optional", "/side <question> | show | promote <n>", "Ask a read-only side question on the active thread or promote an answer", ["btw"]),
  command("checkpoints", "optional", "/checkpoints [turnIndex]", "List per-turn Git checkpoints or inspect a turn diff"),
  command("rewind", "required", "/rewind <turnIndex> [--files|--conversation] [--yes]", "Rewind active thread to a turn checkpoint"),
  command("auto-rotate", "optional", "/auto-rotate [on|off]", "Inspect or toggle pre-authorized account auto-rotation on the current thread"),
  command("pr-watch", "optional", "/pr-watch [list | <owner/repo> <branch> <pr#> [--confirm-pre-push] | off <id>]", "Manage bounded GitHub PR review-comment watchers"),
  command("attach", "optional", "/attach [session-id]", "Attach to a live cloud session terminal (Ctrl+] returns here)"),
  command("pull", "optional", "/pull [team-id]", "Fetch an integrated team branch into this local checkout"),
  command("signal", "required", "/signal <text>", "Add owner direction to the selected project signal inbox"),
  command("halt", "optional", "/halt [status|on|off] [reason]", "Inspect or toggle project autonomous halt"),
  command("digest", "optional", "/digest [hours]", "Show recent host receipts, claims, verdicts, and owner decisions"),
  command("usage", "none", "/usage", "Show current period token and spend usage"),
  command("accounts", "optional", "/accounts [refresh]", "Inspect subscription accounts, instances, continuation domains, and quota pools (or refresh quotas)"),
  command("account", "optional", "/account [id|default]", "Inspect or set the default subscription account or instance for new sessions"),
  command("retry", "none", "/retry", "Retry an unconfirmed mutation with its exact request ID"),
  command("discard", "none", "/discard", "Clear an unconfirmed mutation lock after inspecting status"),
  command("clear", "none", "/clear", "Clear the activity transcript"),
  command("help", "none", "/help", "Show keyboard shortcuts and slash commands", ["?"]),
  command("quit", "none", "/quit", "Exit the interactive workspace (cloud work continues)", ["exit", "q"]),
];

export function matchSlashCommands(query: string): TuiCommandSpec[] {
  const trimmed = query.trim().toLowerCase();
  const name = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
  const prefixes: TuiCommandSpec[] = [];
  const aliasPrefixes: TuiCommandSpec[] = [];
  const substrings: TuiCommandSpec[] = [];
  for (const spec of TUI_COMMANDS) {
    if (spec.name.startsWith(name)) prefixes.push(spec);
    else if (spec.aliases?.some(alias => alias.startsWith(name))) aliasPrefixes.push(spec);
    else if (spec.name.includes(name) || spec.aliases?.some(alias => alias.includes(name))) substrings.push(spec);
  }
  return [...prefixes, ...aliasPrefixes, ...substrings];
}

export function parseSlashInput(raw: string): { spec?: TuiCommandSpec; rawName: string; arg: string } | null {
  const input = raw.trimStart();
  if (!input.startsWith("/")) return null;
  const rawName = input.slice(1).match(/^\S+/)?.[0] ?? "";
  const name = rawName.toLowerCase();
  const spec = TUI_COMMANDS.find(item => item.name === name || item.aliases?.includes(name));
  return { spec, rawName, arg: input.slice(1 + rawName.length).trim() };
}

export function detectActiveMention(text: string, cursor: number): {
  query: string;
  tokenStart: number;
  tokenEnd: number;
} | null {
  if (cursor < 1 || cursor > text.length) return null;
  let tokenStart = cursor;
  while (tokenStart > 0 && !/\s/.test(text[tokenStart - 1])) tokenStart--;
  if (tokenStart === cursor || text[tokenStart] !== "@") return null;
  let tokenEnd = cursor;
  while (tokenEnd < text.length && !/\s/.test(text[tokenEnd])) tokenEnd++;
  return { query: text.slice(tokenStart + 1, cursor), tokenStart, tokenEnd };
}

const bucketOrder: Record<TuiTaskItem["bucket"], number> = {
  "needs-input": 0,
  working: 1,
  review: 2,
  sessions: 3,
  ended: 4,
};

export function matchMentionTargets(snapshot: TuiHostSnapshot, query: string): TuiTaskItem[] {
  const needle = query.trim().toLowerCase();
  return snapshot.tasks.filter(task =>
    [task.id, task.title, task.projectLabel, task.kind, task.status].some(field => field.toLowerCase().includes(needle)),
  ).sort((a, b) => bucketOrder[a.bucket] - bucketOrder[b.bucket]);
}

export function filterTasks(tasks: readonly TuiTaskItem[], filter: TuiTaskFilter): TuiTaskItem[] {
  return tasks.filter(task => filter === "all" || task.bucket === filter);
}
