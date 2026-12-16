import type { ThemePreference } from "../theme/tokens.js";
import { activeQueueDecision, decisionTargetKey } from "../state/decision-queue.js";
import { canPerformMutation, currentDeepView, topOverlay } from "../state/store.js";
import type {
  BeginMutationInput,
  DeviceRole,
  FreshnessState,
  MutationKind,
  OverlayState,
  PtyHandoffRequest,
  SwarmSubView,
  WorkbenchAction,
  WorkbenchApi,
  WorkbenchState,
} from "../state/types.js";

export type SlashCommandCategory = "navigation" | "create" | "control" | "client";

export interface SlashCommandSpec {
  readonly name: string;
  readonly syntax: string;
  readonly category: SlashCommandCategory;
  readonly description: string;
  readonly requiredRole?: "owner" | "controller";
  readonly requiresFresh?: boolean;
}

export interface SlashCommandMenuItem extends SlashCommandSpec {
  readonly eligible: boolean;
  readonly disabledReason?: string;
}

export interface ParsedSlashCommand {
  readonly name: string;
  readonly args: string[];
  readonly rawArgs: string;
}

export type MentionScope = "project" | "session" | "team" | "file" | "any";

export interface ParsedMention {
  readonly raw: string;
  readonly scope: MentionScope;
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

export type SlashExecutionPlan =
  | { kind: "noop" }
  | { kind: "error"; message: string }
  | { kind: "actions"; actions: WorkbenchAction[]; statusMessage?: string }
  | {
      kind: "mutation";
      mutation: Omit<BeginMutationInput, "now">;
      needsRevision?: { targetKind: "team" | "mission"; id: string };
      statusMessage?: string;
    }
  | { kind: "confirm"; overlay: Extract<OverlayState, { kind: "confirm" }> }
  | { kind: "theme"; preference: ThemePreference }
  | { kind: "mouse"; enabled: boolean | "toggle" }
  | { kind: "pager" }
  | { kind: "copy"; text?: string }
  | { kind: "handoff"; request: PtyHandoffRequest }
  | { kind: "pull"; teamId: string }
  | { kind: "brief-refresh"; targetKind: "team" | "session"; targetId: string }
  | { kind: "quit" };

export const SLASH_COMMAND_SPECS: readonly SlashCommandSpec[] = Object.freeze([
  { name: "board", syntax: "/board [project]", category: "navigation", description: "Open Board workspace" },
  { name: "decisions", syntax: "/decisions", category: "navigation", description: "Open Decision Queue" },
  { name: "swarm", syntax: "/swarm [lanes|wall|areas]", category: "navigation", description: "Open Swarm view" },
  { name: "sessions", syntax: "/sessions", category: "navigation", description: "Open Sessions list" },
  { name: "system", syntax: "/system", category: "navigation", description: "Open System workspace" },
  { name: "usage", syntax: "/usage", category: "navigation", description: "Open Usage and Cost" },
  { name: "resources", syntax: "/resources", category: "navigation", description: "Open Host Resources" },
  { name: "permissions", syntax: "/permissions", category: "navigation", description: "Open Permissions" },
  { name: "understand", syntax: "/understand", category: "navigation", description: "Open Workspace Understanding" },
  { name: "mission", syntax: "/mission <objective|id>", category: "create", description: "Start or open a mission", requiredRole: "owner", requiresFresh: true },
  { name: "team", syntax: "/team <objective|id>", category: "create", description: "Start or open a team", requiredRole: "owner", requiresFresh: true },
  { name: "claude", syntax: "/claude [args...]", category: "create", description: "Launch Claude session", requiredRole: "owner", requiresFresh: true },
  { name: "codex", syntax: "/codex [args...]", category: "create", description: "Launch Codex session", requiredRole: "owner", requiresFresh: true },
  { name: "opencode", syntax: "/opencode [args...]", category: "create", description: "Launch OpenCode session", requiredRole: "owner", requiresFresh: true },
  { name: "grok", syntax: "/grok [args...]", category: "create", description: "Launch Grok session", requiredRole: "owner", requiresFresh: true },
  { name: "antigravity", syntax: "/antigravity [args...]", category: "create", description: "Launch Antigravity session", requiredRole: "owner", requiresFresh: true },
  { name: "attach", syntax: "/attach [session-id]", category: "create", description: "Hand off to native provider PTY" },
  { name: "local-ui", syntax: "/local-ui [session-id]", category: "create", description: "Hand off to local provider UI", requiredRole: "owner" },
  { name: "resume", syntax: "/resume [id]", category: "control", description: "Resume current team, mission, or session", requiredRole: "owner", requiresFresh: true },
  { name: "steer", syntax: "/steer <text>", category: "control", description: "Steer active team or mission", requiredRole: "controller", requiresFresh: true },
  { name: "pause", syntax: "/pause [id]", category: "control", description: "Pause active team or mission", requiredRole: "owner", requiresFresh: true },
  { name: "continue", syntax: "/continue [direction]", category: "control", description: "Continue blocked team run", requiredRole: "owner", requiresFresh: true },
  { name: "cancel", syntax: "/cancel [id]", category: "control", description: "Cancel active team or mission", requiredRole: "owner", requiresFresh: true },
  { name: "extend", syntax: "/extend [minutes]", category: "control", description: "Extend mission deadline", requiredRole: "owner", requiresFresh: true },
  { name: "pull", syntax: "/pull [team-id]", category: "control", description: "Pull ready-for-review team branch", requiredRole: "owner" },
  { name: "brief", syntax: "/brief [refresh]", category: "control", description: "Open or refresh repository Brief" },
  { name: "halt", syntax: "/halt [on|off] [host|project ID]", category: "control", description: "View, engage, or release halt", requiredRole: "owner", requiresFresh: true },
  { name: "fuse", syntax: "/fuse [close] [host|project ID]", category: "control", description: "View spend fuse or close tripped fuse", requiredRole: "owner", requiresFresh: true },
  { name: "theme", syntax: "/theme auto|paper|dark|ansi|no-color", category: "client", description: "Switch terminal color theme" },
  { name: "mouse", syntax: "/mouse [on|off|toggle]", category: "client", description: "Toggle mouse capture" },
  { name: "pager", syntax: "/pager", category: "client", description: "Open current view in $PAGER" },
  { name: "copy", syntax: "/copy [text]", category: "client", description: "Copy active content via OSC 52" },
  { name: "keys", syntax: "/keys", category: "client", description: "Toggle keybinding cheat sheet" },
  { name: "quit", syntax: "/quit", category: "client", description: "Exit the workbench" },
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDER_COMMANDS = new Set(["claude", "codex", "opencode", "grok", "antigravity"]);
const THEME_PREFERENCES = new Set<ThemePreference>(["auto", "paper", "dark", "ansi", "no-color"]);
const SWARM_VIEWS = new Set<SwarmSubView>(["lanes", "wall", "areas"]);
const MENTION_BOUNDARY_RE = /[\s(\[{]/;

function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\") {
      escaping = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export function parseMentions(text: string): ParsedMention[] {
  const results: ParsedMention[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "@") continue;
    if (i > 0 && !MENTION_BOUNDARY_RE.test(text[i - 1]!)) continue;
    let end = i + 1;
    while (end < text.length && !/[\s)\]},;]/.test(text[end]!)) {
      end += 1;
    }
    const raw = text.slice(i, end);
    const body = raw.slice(1);
    if (!body) continue;
    const colon = body.indexOf(":");
    let scope: MentionScope = "any";
    let value = body;
    if (colon > 0) {
      const prefix = body.slice(0, colon).toLowerCase();
      const rest = body.slice(colon + 1);
      if ((prefix === "project" || prefix === "session" || prefix === "team" || prefix === "file") && rest.length > 0) {
        scope = prefix;
        value = rest;
      }
    }
    results.push({ raw, scope, value, start: i, end });
    i = end - 1;
  }
  return results;
}

export function stripScopeMentions(
  text: string,
  scopes: readonly MentionScope[] = ["project", "session", "team", "file"],
): string {
  const scopeSet = new Set(scopes);
  const mentions = parseMentions(text).filter(item => scopeSet.has(item.scope));
  if (mentions.length === 0) return text.trim();
  let out = "";
  let cursor = 0;
  for (const mention of mentions) {
    out += text.slice(cursor, mention.start);
    cursor = mention.end;
  }
  out += text.slice(cursor);
  return out.replace(/\s+/g, " ").trim();
}

export function parseSlashCommand(input: string): ParsedSlashCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  const rawArgs = (match[2] ?? "").trim();
  return {
    name,
    args: rawArgs ? tokenizeArgs(rawArgs) : [],
    rawArgs,
  };
}

function roleSatisfies(role: DeviceRole, required?: "owner" | "controller"): boolean {
  if (!required) return true;
  if (required === "owner") return role === "owner";
  return role === "owner" || role === "controller";
}

export function filterSlashCommands(
  query: string,
  role: DeviceRole,
  freshness: FreshnessState,
): SlashCommandMenuItem[] {
  const normalized = query.trim().toLowerCase().replace(/^\//, "");
  return SLASH_COMMAND_SPECS
    .filter(spec => !normalized || spec.name.includes(normalized) || spec.description.toLowerCase().includes(normalized))
    .map(spec => {
      if (!roleSatisfies(role, spec.requiredRole)) {
        return {
          ...spec,
          eligible: false,
          disabledReason: spec.requiredRole === "owner"
            ? "Owner role is required."
            : "Viewer role cannot run this command.",
        };
      }
      if (spec.requiresFresh && !freshness.mutationsAllowed) {
        return {
          ...spec,
          eligible: false,
          disabledReason: "Live feed is degraded or stale.",
        };
      }
      return { ...spec, eligible: true };
    });
}

function checkMutationGate(
  state: WorkbenchState,
  kind: MutationKind,
): { ok: true } | { ok: false; message: string } {
  const gate = canPerformMutation(state, kind);
  if (!gate.allowed) {
    return { ok: false, message: gate.reason ?? "Action is blocked." };
  }
  return { ok: true };
}

function resolveProjectId(state: WorkbenchState, mentions: readonly ParsedMention[], fallbackArg?: string): string | null {
  const projectMention = mentions.find(item => item.scope === "project");
  if (projectMention) return projectMention.value;
  if (fallbackArg) {
    const match = state.projects.find(p => p.id === fallbackArg || p.name.toLowerCase() === fallbackArg.toLowerCase());
    if (match) return match.id;
    return fallbackArg;
  }
  return state.activeProjectId ?? state.projects[0]?.id ?? null;
}

function resolveTeamProjectId(state: WorkbenchState, groupOrProjectId: string | null): string | null {
  if (!groupOrProjectId) return null;
  const group = state.projects.find(p => p.id === groupOrProjectId);
  if (group?.repoProjectIds?.length) {
    return group.repoProjectIds[0]!;
  }
  return groupOrProjectId;
}

function deriveTitle(objective: string, fallback: string): string {
  const clean = objective.replace(/\s+/g, " ").trim();
  if (!clean) return fallback;
  return clean.length > 96 ? `${clean.slice(0, 95)}…` : clean;
}

function resolveActiveControlTarget(
  state: WorkbenchState,
  explicitId: string | undefined,
  mentions: readonly ParsedMention[],
): { kind: "team" | "mission"; id: string; revision?: number } | null {
  const deep = currentDeepView(state);
  const teamMention = mentions.find(item => item.scope === "team")?.value;
  if (teamMention) {
    return { kind: "team", id: teamMention };
  }
  if (deep?.kind === "team") {
    return { kind: "team", id: explicitId || deep.teamId };
  }
  if (deep?.kind === "mission") {
    return {
      kind: "mission",
      id: explicitId || deep.missionId,
      revision: state.missionView.snapshot?.mission.revision,
    };
  }
  if (explicitId) {
    const boardMatch = state.board.snapshot.items.find(item => item.id === explicitId);
    if (boardMatch?.kind === "team") return { kind: "team", id: explicitId };
    if (boardMatch?.kind === "mission") return { kind: "mission", id: explicitId };
    return { kind: "team", id: explicitId };
  }
  return null;
}

function resolveSessionTarget(
  state: WorkbenchState,
  explicitId: string | undefined,
  mentions: readonly ParsedMention[],
): string | null {
  const mentioned = mentions.find(item => item.scope === "session")?.value;
  if (mentioned) return mentioned;
  if (explicitId) return explicitId;
  const deep = currentDeepView(state);
  if (deep?.kind === "session") return deep.sessionId;
  if (state.activeWorkspace === "sessions" && state.sessions.selectedSessionId) {
    return state.sessions.selectedSessionId;
  }
  return null;
}

export function planSlashExecution(
  input: string,
  state: WorkbenchState,
): SlashExecutionPlan {
  const parsed = parseSlashCommand(input);
  if (!parsed) return { kind: "noop" };

  const mentions = parseMentions(parsed.rawArgs);
  const deep = currentDeepView(state);

  switch (parsed.name) {
    case "board": {
      const actions: WorkbenchAction[] = [{ type: "navigate-workspace", workspace: "board" }];
      if (parsed.args[0]) {
        const target = parsed.args[0] === "all" ? null : resolveProjectId(state, mentions, parsed.args[0]);
        actions.push({ type: "set-active-project", projectId: target });
      }
      return { kind: "actions", actions };
    }
    case "decisions":
      return { kind: "actions", actions: [{ type: "navigate-workspace", workspace: "decisions" }] };
    case "swarm": {
      const actions: WorkbenchAction[] = [{ type: "navigate-workspace", workspace: "swarm" }];
      const sub = parsed.args[0]?.toLowerCase() as SwarmSubView | undefined;
      if (sub) {
        if (!SWARM_VIEWS.has(sub)) {
          return { kind: "error", message: "Usage: /swarm [lanes|wall|areas]" };
        }
        actions.push({ type: "swarm-set-subview", subView: sub });
      }
      return { kind: "actions", actions };
    }
    case "sessions":
      return { kind: "actions", actions: [{ type: "navigate-workspace", workspace: "sessions" }] };
    case "system":
      return { kind: "actions", actions: [{ type: "navigate-workspace", workspace: "system" }] };
    case "usage":
      return {
        kind: "actions",
        actions: [
          { type: "navigate-workspace", workspace: "system" },
          { type: "system-set-tab", tab: "usage" },
        ],
      };
    case "resources":
      return {
        kind: "actions",
        actions: [
          { type: "navigate-workspace", workspace: "system" },
          { type: "system-set-tab", tab: "resources" },
        ],
      };
    case "permissions":
      return {
        kind: "actions",
        actions: [
          { type: "navigate-workspace", workspace: "system" },
          { type: "system-set-tab", tab: "permissions" },
        ],
      };
    case "understand":
      return {
        kind: "actions",
        actions: [
          { type: "navigate-workspace", workspace: "system" },
          { type: "system-set-tab", tab: "understanding" },
        ],
      };
    case "mission": {
      if (parsed.args.length === 1 && UUID_RE.test(parsed.args[0]!)) {
        return {
          kind: "actions",
          actions: [{ type: "push-deep-view", view: { kind: "mission", missionId: parsed.args[0]! } }],
        };
      }
      const gate = checkMutationGate(state, "mission-create");
      if (!gate.ok) return { kind: "error", message: gate.message };
      const objective = stripScopeMentions(parsed.rawArgs, ["project"]);
      if (!objective) return { kind: "error", message: "Usage: /mission <objective> (or /mission <mission-id>)" };
      const groupId = resolveProjectId(state, mentions);
      if (!groupId) return { kind: "error", message: "Select a project first or include @project:<id>." };
      return {
        kind: "mutation",
        mutation: {
          targetKey: `mission-create:${groupId}`,
          kind: "mission-create",
          path: "/missions",
          method: "POST",
          payload: { groupId, objective },
        },
        statusMessage: `Starting mission in ${groupId}...`,
      };
    }
    case "team": {
      if (parsed.args.length === 1 && UUID_RE.test(parsed.args[0]!)) {
        return {
          kind: "actions",
          actions: [{ type: "push-deep-view", view: { kind: "team", teamId: parsed.args[0]!, tab: "board" } }],
        };
      }
      const gate = checkMutationGate(state, "team-create");
      if (!gate.ok) return { kind: "error", message: gate.message };
      const objective = stripScopeMentions(parsed.rawArgs, ["project"]);
      if (!objective) return { kind: "error", message: "Usage: /team <objective> (or /team <team-id>)" };
      const projectId = resolveTeamProjectId(state, resolveProjectId(state, mentions));
      if (!projectId) return { kind: "error", message: "Select a project first or include @project:<id>." };
      return {
        kind: "mutation",
        mutation: {
          targetKey: `team-create:${projectId}`,
          kind: "team-create",
          path: "/teams",
          method: "POST",
          payload: {
            projectId,
            provider: "claude",
            useConfiguredLineup: true,
            title: deriveTitle(objective, "Team run"),
            objective,
          },
        },
        statusMessage: `Starting team in ${projectId}...`,
      };
    }
    case "claude":
    case "codex":
    case "opencode":
    case "grok":
    case "antigravity": {
      const gate = checkMutationGate(state, "session-create");
      if (!gate.ok) return { kind: "error", message: gate.message };
      const projectId = resolveTeamProjectId(state, resolveProjectId(state, mentions));
      if (!projectId) return { kind: "error", message: "Select a project first or include @project:<id>." };
      const cleanedArgsText = stripScopeMentions(parsed.rawArgs, ["project"]);
      const nativeArgs = cleanedArgsText ? tokenizeArgs(cleanedArgsText) : [];
      const title = deriveTitle(cleanedArgsText, `${parsed.name} session`);
      return {
        kind: "mutation",
        mutation: {
          targetKey: `session-create:${parsed.name}:${projectId}`,
          kind: "session-create",
          path: "/sessions",
          method: "POST",
          payload: {
            provider: parsed.name,
            projectId,
            title,
            ...(cleanedArgsText.length === 0 ? { generatedTitle: true } : {}),
            nativeArgs,
          },
        },
        statusMessage: `Launching ${parsed.name} session in ${projectId}...`,
      };
    }
    case "attach": {
      const sessionId = resolveSessionTarget(state, parsed.args[0], mentions);
      if (!sessionId) return { kind: "error", message: "Open or select a session first, or pass /attach <session-id>." };
      return { kind: "handoff", request: { sessionId, reason: "attach" } };
    }
    case "local-ui": {
      if (state.role !== "owner") {
        return { kind: "error", message: "Owner role is required to open the local provider UI." };
      }
      const sessionId = resolveSessionTarget(state, parsed.args[0], mentions);
      if (!sessionId) return { kind: "error", message: "Open or select a session first, or pass /local-ui <session-id>." };
      return { kind: "handoff", request: { sessionId, reason: "local-ui" } };
    }
    case "steer": {
      const target = resolveActiveControlTarget(state, undefined, mentions);
      if (!target) return { kind: "error", message: "Open a team or mission inspector before running /steer." };
      const text = stripScopeMentions(parsed.rawArgs, ["team"]);
      if (!text) return { kind: "error", message: "Usage: /steer <direction>" };
      const kind: MutationKind = target.kind === "team" ? "team-steer" : "mission-steer";
      const gate = checkMutationGate(state, kind);
      if (!gate.ok) return { kind: "error", message: gate.message };
      const path = target.kind === "team" ? `/teams/${encodeURIComponent(target.id)}/steer` : `/missions/${encodeURIComponent(target.id)}/steer`;
      return {
        kind: "mutation",
        mutation: {
          targetKey: `${target.kind}-steer:${target.id}`,
          kind,
          path,
          method: "POST",
          ...(target.revision !== undefined ? { revision: target.revision } : {}),
          payload: { text },
        },
        ...(target.revision === undefined ? { needsRevision: { targetKind: target.kind, id: target.id } } : {}),
        statusMessage: `Steering ${target.kind} ${target.id.slice(0, 8)}...`,
      };
    }
    case "pause":
    case "resume": {
      if (parsed.name === "resume" && (deep?.kind === "session" || (deep === null && state.activeWorkspace === "sessions"))) {
        const sessionId = resolveSessionTarget(state, parsed.args[0], mentions);
        if (!sessionId) return { kind: "error", message: "Select a session or pass /resume <session-id>." };
        return { kind: "handoff", request: { sessionId, reason: "attach" } };
      }
      const target = resolveActiveControlTarget(state, parsed.args[0], mentions);
      if (!target) {
        if (parsed.name === "resume" && parsed.args[0]) {
          return { kind: "handoff", request: { sessionId: parsed.args[0], reason: "attach" } };
        }
        return { kind: "error", message: `Open a team or mission inspector before running /${parsed.name}.` };
      }
      const kind: MutationKind = target.kind === "team" ? "team-control" : "mission-control";
      const gate = checkMutationGate(state, kind);
      if (!gate.ok) return { kind: "error", message: gate.message };
      const path = target.kind === "team"
        ? `/teams/${encodeURIComponent(target.id)}/${parsed.name}`
        : `/missions/${encodeURIComponent(target.id)}/${parsed.name}`;
      return {
        kind: "mutation",
        mutation: {
          targetKey: `${target.kind}-${parsed.name}:${target.id}`,
          kind,
          path,
          method: "POST",
          ...(target.revision !== undefined ? { revision: target.revision } : {}),
          payload: {},
        },
        ...(target.revision === undefined ? { needsRevision: { targetKind: target.kind, id: target.id } } : {}),
        statusMessage: `${parsed.name === "pause" ? "Pausing" : "Resuming"} ${target.kind} ${target.id.slice(0, 8)}...`,
      };
    }
    case "continue": {
      const target = resolveActiveControlTarget(state, undefined, mentions);
      if (!target || target.kind !== "team") {
        return { kind: "error", message: "Open a team inspector before running /continue." };
      }
      const gate = checkMutationGate(state, "team-control");
      if (!gate.ok) return { kind: "error", message: gate.message };
      const direction = stripScopeMentions(parsed.rawArgs, ["team"]);
      return {
        kind: "mutation",
        mutation: {
          targetKey: `team-continue:${target.id}`,
          kind: "team-control",
          path: `/teams/${encodeURIComponent(target.id)}/continue`,
          method: "POST",
          ...(target.revision !== undefined ? { revision: target.revision } : {}),
          payload: direction ? { text: direction } : {},
        },
        ...(target.revision === undefined ? { needsRevision: { targetKind: "team", id: target.id } } : {}),
        statusMessage: `Continuing team ${target.id.slice(0, 8)}...`,
      };
    }
    case "cancel": {
      const target = resolveActiveControlTarget(state, parsed.args[0], mentions);
      if (!target) return { kind: "error", message: "Open a team or mission inspector before running /cancel." };
      const kind: MutationKind = target.kind === "team" ? "team-control" : "mission-control";
      const gate = checkMutationGate(state, kind);
      if (!gate.ok) return { kind: "error", message: gate.message };
      return {
        kind: "confirm",
        overlay: {
          kind: "confirm",
          id: `cancel:${target.kind}:${target.id}`,
          title: `Cancel ${target.kind}`,
          message: `Cancel ${target.kind} ${target.id.slice(0, 8)}? Press Enter to confirm or Esc to abort.`,
          typedPhrase: "",
          actionTag: `${target.kind}-cancel`,
          targetKey: `${target.kind}-cancel:${target.id}`,
          payload: { targetKind: target.kind, id: target.id, ...(target.revision !== undefined ? { revision: target.revision } : {}) },
        },
      };
    }
    case "extend": {
      const target = resolveActiveControlTarget(state, undefined, mentions);
      if (!target || target.kind !== "mission") {
        return { kind: "error", message: "Open a mission inspector before running /extend." };
      }
      const gate = checkMutationGate(state, "mission-control");
      if (!gate.ok) return { kind: "error", message: gate.message };
      const rawMinutes = parsed.args[0] ? Number.parseInt(parsed.args[0], 10) : 60;
      if (!Number.isInteger(rawMinutes) || rawMinutes < 5 || rawMinutes > 1440) {
        return { kind: "error", message: "Usage: /extend [minutes] (integer between 5 and 1440)" };
      }
      return {
        kind: "mutation",
        mutation: {
          targetKey: `mission-extend:${target.id}`,
          kind: "mission-control",
          path: `/missions/${encodeURIComponent(target.id)}/extend`,
          method: "POST",
          ...(target.revision !== undefined ? { revision: target.revision } : {}),
          payload: { minutes: rawMinutes },
        },
        ...(target.revision === undefined ? { needsRevision: { targetKind: "mission", id: target.id } } : {}),
        statusMessage: `Extending mission ${target.id.slice(0, 8)} by ${rawMinutes}m...`,
      };
    }
    case "pull": {
      if (state.role !== "owner") {
        return { kind: "error", message: "Owner role is required to pull a team branch." };
      }
      const teamId = parsed.args[0] ?? (deep?.kind === "team" ? deep.teamId : null);
      if (!teamId) return { kind: "error", message: "Open a team inspector or pass /pull <team-id>." };
      return { kind: "pull", teamId };
    }
    case "brief": {
      const refresh = parsed.args[0]?.toLowerCase() === "refresh";
      if (deep?.kind === "team") {
        if (refresh) return { kind: "brief-refresh", targetKind: "team", targetId: deep.teamId };
        return { kind: "actions", actions: [{ type: "team-set-tab", tab: "brief" }] };
      }
      if (deep?.kind === "session") {
        if (refresh) return { kind: "brief-refresh", targetKind: "session", targetId: deep.sessionId };
        return { kind: "actions", actions: [{ type: "sessions-set-tab", tab: "brief" }] };
      }
      return {
        kind: "actions",
        actions: [
          { type: "navigate-workspace", workspace: "system" },
          { type: "system-set-tab", tab: "understanding" },
        ],
      };
    }
    case "halt": {
      if (parsed.args.length === 0) {
        return {
          kind: "actions",
          actions: [
            { type: "navigate-workspace", workspace: "system" },
            { type: "system-set-tab", tab: "fuse" },
          ],
        };
      }
      const gate = checkMutationGate(state, "halt");
      if (!gate.ok) return { kind: "error", message: gate.message };
      const verb = parsed.args[0]!.toLowerCase();
      if (verb !== "on" && verb !== "off") {
        return { kind: "error", message: "Usage: /halt [on|off] [host|project ID] [reason]" };
      }
      const scopeToken = (parsed.args[1] ?? "host").toLowerCase();
      const scope: "host" | "project" = scopeToken === "project" || scopeToken === "--project" ? "project" : "host";
      const projectId = scope === "project"
        ? (parsed.args[2] ?? resolveTeamProjectId(state, resolveProjectId(state, mentions)))
        : undefined;
      if (scope === "project" && !projectId) {
        return { kind: "error", message: "Specify a project ID: /halt on project <id>" };
      }
      const hasExplicitScope = scopeToken === "host" || scopeToken === "--host" || scopeToken === "project" || scopeToken === "--project";
      const restStart = scope === "project" ? 3 : (hasExplicitScope ? 2 : 1);
      const restTokens = parsed.args.slice(restStart);
      const keepPaused = verb === "off" && restTokens.includes("--keep-paused");
      const reason = verb === "on" ? restTokens.join(" ").trim() : "";
      const targetDesc = scope === "host" ? "the entire host" : `project ${projectId}`;
      return {
        kind: "confirm",
        overlay: {
          kind: "confirm",
          id: `halt:${verb}:${scope}:${projectId ?? "host"}`,
          title: verb === "on" ? "Engage Halt" : "Release Halt",
          message: verb === "on"
            ? `Halt autonomous work on ${targetDesc}? Press Enter to confirm or Esc to cancel.`
            : `Release halt on ${targetDesc}? Press Enter to confirm or Esc to cancel.`,
          typedPhrase: "",
          actionTag: verb === "on" ? "halt-engage" : "halt-release",
          targetKey: `halt:${verb}:${scope}:${projectId ?? "host"}`,
          payload: {
            scope,
            ...(projectId ? { projectId } : {}),
            ...(reason ? { reason } : {}),
            ...(keepPaused ? { keepPaused: true } : {}),
          },
        },
      };
    }
    case "fuse": {
      if (parsed.args.length === 0) {
        return {
          kind: "actions",
          actions: [
            { type: "navigate-workspace", workspace: "system" },
            { type: "system-set-tab", tab: "fuse" },
          ],
        };
      }
      if (parsed.args[0]!.toLowerCase() !== "close") {
        return { kind: "error", message: "Usage: /fuse [close [host|project ID]]" };
      }
      const gate = checkMutationGate(state, "fuse");
      if (!gate.ok) return { kind: "error", message: gate.message };
      const scopeToken = (parsed.args[1] ?? "host").toLowerCase();
      const scope: "host" | "project" = scopeToken === "project" || scopeToken === "--project" ? "project" : "host";
      const projectId = scope === "project"
        ? (parsed.args[2] ?? resolveTeamProjectId(state, resolveProjectId(state, mentions)))
        : undefined;
      if (scope === "project" && !projectId) {
        return { kind: "error", message: "Specify a project ID: /fuse close project <id>" };
      }
      const targetDesc = scope === "host" ? "host" : `project ${projectId}`;
      return {
        kind: "confirm",
        overlay: {
          kind: "confirm",
          id: `fuse-close:${scope}:${projectId ?? "host"}`,
          title: "Close Spend Fuse",
          message: `Close the spend fuse for ${targetDesc}? Press Enter to confirm or Esc to cancel.`,
          typedPhrase: "",
          actionTag: "fuse-close",
          targetKey: `fuse-close:${scope}:${projectId ?? "host"}`,
          payload: scope === "host" ? { scope: "host" } : { scope: "project", projectId },
        },
      };
    }
    case "theme": {
      const requested = (parsed.args[0] ?? "auto").toLowerCase() as ThemePreference;
      if (!THEME_PREFERENCES.has(requested)) {
        return { kind: "error", message: "Usage: /theme auto|paper|dark|ansi|no-color" };
      }
      return { kind: "theme", preference: requested };
    }
    case "mouse": {
      const mode = (parsed.args[0] ?? "toggle").toLowerCase();
      if (mode === "on") return { kind: "mouse", enabled: true };
      if (mode === "off") return { kind: "mouse", enabled: false };
      if (mode === "toggle") return { kind: "mouse", enabled: "toggle" };
      return { kind: "error", message: "Usage: /mouse [on|off|toggle]" };
    }
    case "pager":
      return { kind: "pager" };
    case "copy":
      return { kind: "copy", ...(parsed.rawArgs ? { text: parsed.rawArgs } : {}) };
    case "keys":
      return {
        kind: "actions",
        actions: [{ type: "push-overlay", overlay: { kind: "help", context: deep ? deep.kind : state.activeWorkspace } }],
      };
    case "quit":
      return { kind: "quit" };
    default:
      return { kind: "error", message: `Unknown command: /${parsed.name}. Type /keys or open Ctrl+K.` };
  }
}

export async function resolveMissingRevision(
  api: WorkbenchApi,
  targetKind: "team" | "mission",
  id: string,
  signal?: AbortSignal,
): Promise<number> {
  const path = targetKind === "team" ? `/teams/${encodeURIComponent(id)}` : `/missions/${encodeURIComponent(id)}`;
  const record = await api.json<{ revision?: unknown }>(path, undefined, signal);
  if (typeof record?.revision !== "number" || !Number.isInteger(record.revision) || record.revision < 1) {
    throw new Error(`Could not read current revision for ${targetKind} ${id}.`);
  }
  return record.revision;
}

export function isKnownProviderSlashCommand(name: string): boolean {
  return PROVIDER_COMMANDS.has(name);
}

export type ComposerMutationPlan =
  | {
      ok: true;
      mutation: BeginMutationInput;
      needsRevision?: { targetKind: "team" | "mission"; id: string };
    }
  | { ok: false; message: string };

function planDecisionAnswerMutation(
  state: WorkbenchState,
  active: WorkbenchState["decisions"]["decisions"][number],
  text: string,
  requestId: string,
  now: number,
): ComposerMutationPlan {
  if (active.kind === "session" && active.terminalOnly) {
    return { ok: false, message: "Terminal-only prompt requires native terminal attach." };
  }
  const kind = active.kind === "session" ? "session-answer" : "decision-answer";
  const gate = canPerformMutation(state, kind, active.kind);
  if (!gate.allowed) return { ok: false, message: gate.reason ?? "Decision answer blocked." };
  const path = active.answerPath.startsWith("/api/") ? active.answerPath.slice(4) : active.answerPath;
  return {
    ok: true,
    mutation: {
      targetKey: decisionTargetKey(active.key),
      kind,
      path,
      method: "POST",
      ...(active.kind === "session"
        ? { promptId: active.prompt.id }
        : { revision: active.revision, decisionId: active.decision.id }),
      decisionKind: active.kind,
      payload: active.kind === "session" ? { promptId: active.prompt.id, text } : { revision: active.revision, text },
      requestId,
      now,
    },
  };
}

export function planComposerMutation(
  state: WorkbenchState,
  text: string,
  requestId: string,
  now: number,
): ComposerMutationPlan {
  const overlay = topOverlay(state);
  if (overlay?.kind === "decision-inline") {
    const matched = state.decisions.decisions.find(item => item.key === overlay.decisionKey);
    if (!matched) return { ok: false, message: "Selected decision is no longer open." };
    return planDecisionAnswerMutation(state, matched, text, requestId, now);
  }
  const deep = currentDeepView(state);
  if (deep?.kind === "session") {
    const gate = canPerformMutation(state, "session-answer");
    if (!gate.allowed) return { ok: false, message: gate.reason ?? "Session input blocked." };
    return {
      ok: true,
      mutation: {
        targetKey: `composer:session:${deep.sessionId}`,
        kind: "session-answer",
        path: `/sessions/${encodeURIComponent(deep.sessionId)}/input`,
        method: "POST",
        payload: { text, submit: true },
        requestId,
        now,
      },
    };
  }
  if (deep?.kind === "team") {
    const gate = canPerformMutation(state, "team-steer");
    if (!gate.allowed) return { ok: false, message: gate.reason ?? "Team steering blocked." };
    return {
      ok: true,
      mutation: {
        targetKey: `composer:team:${deep.teamId}`,
        kind: "team-steer",
        path: `/teams/${encodeURIComponent(deep.teamId)}/steer`,
        method: "POST",
        payload: { text },
        requestId,
        now,
      },
      needsRevision: { targetKind: "team", id: deep.teamId },
    };
  }
  if (deep?.kind === "mission") {
    const gate = canPerformMutation(state, "mission-steer");
    if (!gate.allowed) return { ok: false, message: gate.reason ?? "Mission steering blocked." };
    const revision = state.missionView.snapshot?.mission.revision;
    return {
      ok: true,
      mutation: {
        targetKey: `composer:mission:${deep.missionId}`,
        kind: "mission-steer",
        path: `/missions/${encodeURIComponent(deep.missionId)}/steer`,
        method: "POST",
        ...(revision !== undefined ? { revision } : {}),
        payload: { text },
        requestId,
        now,
      },
      ...(revision === undefined ? { needsRevision: { targetKind: "mission", id: deep.missionId } } : {}),
    };
  }
  if (state.activeWorkspace === "decisions") {
    const active = activeQueueDecision(state.decisions);
    if (!active) return { ok: false, message: "No active decision selected." };
    return planDecisionAnswerMutation(state, active, text, requestId, now);
  }
  const projectId = state.activeProjectId ?? state.projects[0]?.id ?? null;
  if (!projectId) return { ok: false, message: "Select a project first." };
  if (state.board.composerMode === "mission") {
    const gate = canPerformMutation(state, "mission-create");
    if (!gate.allowed) return { ok: false, message: gate.reason ?? "Mission creation blocked." };
    return {
      ok: true,
      mutation: {
        targetKey: `composer:board:${projectId}:mission`,
        kind: "mission-create",
        path: "/missions",
        method: "POST",
        payload: { groupId: projectId, objective: text },
        requestId,
        now,
      },
    };
  }
  if (state.board.composerMode === "team") {
    const gate = canPerformMutation(state, "team-create");
    if (!gate.allowed) return { ok: false, message: gate.reason ?? "Team creation blocked." };
    const teamProjectId = resolveTeamProjectId(state, projectId) ?? projectId;
    return {
      ok: true,
      mutation: {
        targetKey: `composer:board:${teamProjectId}:team`,
        kind: "team-create",
        path: "/teams",
        method: "POST",
        payload: {
          projectId: teamProjectId,
          provider: "claude",
          useConfiguredLineup: true,
          title: deriveTitle(text, "Team run"),
          objective: text,
        },
        requestId,
        now,
      },
    };
  }
  const gate = canPerformMutation(state, "session-create");
  if (!gate.allowed) return { ok: false, message: gate.reason ?? "Session creation blocked." };
  const sessionProjectId = resolveTeamProjectId(state, projectId) ?? projectId;
  return {
    ok: true,
    mutation: {
      targetKey: `composer:board:${sessionProjectId}:session`,
      kind: "session-create",
      path: "/sessions",
      method: "POST",
      payload: {
        provider: "claude",
        projectId: sessionProjectId,
        title: deriveTitle(text, "claude session"),
        prompt: text,
      },
      requestId,
      now,
    },
  };
}
