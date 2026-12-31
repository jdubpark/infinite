import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { z } from "zod";
import { ProvenanceFlowState, type PersistedProvenanceState } from "../authority/provenance.js";
import type { AuthorityStamp } from "../authority/types.js";
import { codeModeEnabled } from "../code-mode.js";
import { DEFAULT_HOOKS } from "../config.js";
import { assertFreshAntigravityProfile } from "../context-continuation.js";
import { assignmentEnvironment, buildLaunch, composeLaunchPrompt, headlessLaunch, scoutCodeModeEnabled, scoutLaunch, sessionAgentProfile, teamModelLaunch } from "../launch.js";
import type { HeadlessPermissionChannel } from "../permission-headless.js";
import type { ContextSnapshotWithProvenance, ProjectContexts } from "../project-context.js";
import { teamCommandSchema } from "../schema-primitives.js";
import { sudoShape } from "../sudo-profile.js";
import {
  codexMemberToolInstructions, codexSandboxInstructions, contextAccessInstructions, entryCommand, reportCommand, reportingInstructions,
} from "../team-prompt-sections.js";
import type { TeamAssignment, TeamMember, TeamRun } from "../team-types.js";
import { DEFAULT_TERMINAL_SIZE } from "../terminal-size.js";
import type { AgentProfile, Bootstrap, Config, Provider } from "../types.js";
import { addProjectIdToLaunchEnv } from "../worker-env.js";
import { codexMember, codexViewerArgs, requireReviewModel } from "./codex-profile.js";
import { viewerScript } from "./codex-viewer-protocol.js";
import { resolveLaunchWatchdog, type SpritesConfig } from "./config.js";
import { assertGuestPaths, checkCredentials, pathDelimiter } from "./guest-input.js";
import { SPRITE_TMP, SPRITE_WORK, spriteLaunchSpecSchema, type SpriteLaunchSpec, type SpriteUser } from "./launch-spec.js";
import { SPRITE_MEMBER_PROVIDERS, SPRITE_MEMBER_ROLES, SPRITE_SCRATCH } from "./member-types.js";

const node = "/usr/local/bin/node";
const dist = "/opt/infinite/packages/host/dist/";
type MemberProvider = typeof SPRITE_MEMBER_PROVIDERS[number];

function mapRoot(text: string, root: string, guest: string) {
  return text.replaceAll(root, (match, start: number) => {
    if (start && !pathDelimiter.test(text[start - 1])) return match;
    const end = start + match.length;
    const next = text[end];
    return !next || next === "/" || pathDelimiter.test(next) ||
      next === "." && (end + 1 === text.length || /\s/.test(text[end + 1])) ? guest : match;
  });
}

function supported(provider: Provider): provider is MemberProvider {
  return SPRITE_MEMBER_PROVIDERS.some(value => value === provider);
}

export type SpritePlacementBlocker = "replay-ineligible" | "sprite-unavailable" | "provider-unsupported" |
  "project-disabled" | "role-disabled" | "connectors-missing" | "connector-unready";

export function spritePlacementBlockers(
  config: Pick<SpritesConfig, "members" | "connectors" | "codexReviewer"> | undefined, agyReady: boolean,
  run: Pick<TeamRun, "projectId" | "provider" | "replay" | "relayApplied">, member: Pick<TeamMember, "provider" | "role">,
  inherited = false,
): SpritePlacementBlocker[] {
  const blockers: SpritePlacementBlocker[] = [];
  const provider = member.provider ?? run.provider;
  const codex = provider === "codex" && codexMember(run, member.role);
  const delivery = member.role === "delivery";
  if (!supported(provider) && !codex || delivery && !(run.relayApplied === true && provider === "claude"))
    blockers.push("provider-unsupported");
  if (codex && !config?.codexReviewer) blockers.push("connectors-missing");
  if (run.replay) blockers.push("replay-ineligible");
  if (!config) return [...blockers, "sprite-unavailable"];
  if (!inherited || codex || delivery) {
    if (!config.members?.projects.includes(run.projectId)) blockers.push("project-disabled");
    if (!(config.members?.roles ?? SPRITE_MEMBER_ROLES).some(role => role === member.role)) blockers.push("role-disabled");
  }
  if (supported(provider)) {
    const { claude, agyCloudCode, agyUserInfo } = config.connectors ?? {};
    if (provider === "claude" ? !claude : !agyCloudCode || !agyUserInfo) blockers.push("connectors-missing");
    else if (provider !== "claude" && !agyReady) blockers.push("connector-unready");
  }
  return blockers;
}

export function spritePlacement(
  config: Pick<SpritesConfig, "members" | "connectors" | "codexReviewer"> | undefined, agyReady: boolean,
  run: Pick<TeamRun, "projectId" | "provider" | "replay" | "relayApplied">, member: Pick<TeamMember, "provider" | "role">,
  inherited = false,
): boolean {
  return spritePlacementBlockers(config, agyReady, run, member, inherited).length === 0;
}

function referencesHostPath(config: Config, text: string) {
  const roots = new Set<string>();
  for (const path of [config.stateDir, config.runDir, config.socketDir, config.teams?.workspaceDir,
    ...config.projects.map(project => project.path), homedir()]) {
    if (!path) continue;
    roots.add(resolve(path));
    try { roots.add(realpathSync.native(path)); } catch {}
  }
  roots.delete("/");
  for (const root of roots) {
    for (let index = text.indexOf(root); index !== -1; index = text.indexOf(root, index + 1)) {
      if (index && /[\p{L}\p{N}_.-]/u.test(text[index - 1]) && !/^-[a-zA-Z]$/.test(text.slice(index - 2, index))) continue;
      const end = index + root.length;
      if (!/[\p{L}\p{N}_.-]/u.test(text[end] ?? "") ||
          text[end] === "." && !/[\p{L}\p{N}_-]/u.test(text[end + 1] ?? "")) return true;
    }
  }
  return false;
}

function guestProfile(provider: MemberProvider, profile: AgentProfile): AgentProfile {
  let args = profile.args;
  if (/(^|\/)sudo$/.test(profile.command)) {
    const shape = sudoShape(args);
    if (!shape.ok) throw new Error("Invalid Sprite provider wrapper");
    args = shape.providerArgs;
  }
  const switches = new Set(["--print", "-p", "--verbose", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--debug",
    "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--include-partial-messages", "--yolo", "--sandbox"]);
  const values = new Set(["--model", "--effort", "--max-turns", "--max-budget-usd", "--permission-mode", "--output-format", "--mode"]);
  const lists = new Set(["--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--tools"]);
  const invalid = () => new Error("The provider profile includes an unsupported Sprite argument");
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s);
    if (switches.has(flag) && (inline === undefined || /^(true|false)$/.test(inline))) continue;
    if (values.has(flag)) {
      const value = inline ?? args[++i];
      const grammar = flag === "--model" ? /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/ : /^[\w][\w.:-]*$/;
      if (!value || !grammar.test(value)) throw invalid();
    } else if (lists.has(flag)) {
      const rules = inline === undefined ? [] : [inline];
      if (inline === undefined) while (i + 1 < args.length && !args[i + 1].startsWith("-")) rules.push(args[++i]);
      if (!rules.length || rules.some(rule => !/^[\w ,:*().-]*$/.test(rule))) throw invalid();
    } else throw invalid();
  }
  return { command: provider === "claude" ? "claude" : "agy", args };
}

export function spriteArgv(
  provider: Provider, profile: AgentProfile, prompt: string, team: TeamAssignment, hooks: Bootstrap["attention"]["hooks"],
  channel: number | false, codeMode: boolean,
): string[] {
  if (!supported(provider)) throw new Error("Unsupported Sprite provider");
  const launchProfile = provider === "claude" ? { ...profile, args: [...profile.args, "--add-dir", SPRITE_SCRATCH] } : profile;
  const result = buildLaunch(provider, launchProfile, prompt, "runner", dist + "hook-relay.js", hooks, true, undefined,
    undefined, SPRITE_WORK, team.entryTools, channel, false, codeMode, 0, node, team.role === "delivery");
  return [result.command, ...result.args];
}

export function spriteProfile(config: Config, provider: Provider, model?: TeamMember["modelProfile"]) {
  const configured = sessionAgentProfile(config, provider);
  if (provider === "codex") {
    requireReviewModel(model);
    const sudo = configured?.command === "/usr/bin/sudo" && sudoShape(configured.args);
    const server = configured?.appServerCommand === "/usr/bin/sudo" && sudoShape(configured.appServerArgs ?? []);
    if (!config.sprites?.codexReviewer || !sudo || !sudo.ok || sudo.providerArgs.length || !sudo.executable.endsWith("/codex") ||
        (configured?.appServerCommand || configured?.appServerArgs) &&
          (!server || !server.ok || server.providerArgs.length || !server.executable.endsWith("/codex-app-server")))
      throw new Error("Unsupported Codex reviewer profile");
    return { provider, profile: { command: node, args: [viewerScript] } };
  }
  if (!supported(provider)) throw new Error("Unsupported Sprite provider");
  if (!configured) throw new Error("Provider is not configured on this host");
  if (provider === "antigravity") assertFreshAntigravityProfile(configured);
  return { provider, profile: guestProfile(provider, teamModelLaunch(configured, model)) };
}

export function spritePlan(
  config: Config, run: Pick<TeamRun, "provider" | "projectId" | "workspace" | "relayApplied" | "replay"> & Partial<Pick<TeamRun, "baseCommit">> & { members?: Pick<TeamMember, "cwd" | "scratchDirectory">[] },
  member: Pick<TeamMember, "provider" | "modelProfile" | "prompt" | "cwd" | "scratchDirectory"> & Partial<Pick<TeamMember, "baseCommit">>, team: TeamAssignment,
  context: ReturnType<ProjectContexts["snapshot"]> | ContextSnapshotWithProvenance, teamContext: object, channel?: Pick<HeadlessPermissionChannel, "admit">,
) {
  const { provider, profile } = spriteProfile(config, member.provider ?? run.provider, member.modelProfile);
  if (provider === "codex" || team.role === "delivery") {
    if (team.role === "mission-coordinator" || !spritePlacement(config.sprites, false, run, { role: team.role, provider }) ||
        provider === "codex" && (team.entryTools || context.text))
      throw new Error("Unsupported isolated assignment");
  }
  const scout = team.role === "scout";
  const scoutMode = scout && scoutCodeModeEnabled(config.codeMode?.claude, provider);
  const launchProfile = scout ? scoutLaunch(provider, profile, { entryTools: team.entryTools, codeMode: scoutMode }) : profile;
  const headless = provider === "codex" ? undefined : channel?.admit({ provider, profile: launchProfile, session: { projectId: run.projectId, team }, hooks: true });
  const codeMode = scout ? scoutMode : team.role !== "delivery" && codeModeEnabled(config.codeMode?.claude, provider, {
    headless: headlessLaunch(provider, profile, true).headless, served: headless?.record.channel === true, excluded: false,
  });
  const prompt = composeLaunchPrompt(context, member.prompt, provider, true, codeMode);
  const hooks = config.attention?.hooks ?? DEFAULT_HOOKS;
  const roots = [member.cwd, run.workspace, context.root, config.projects.find(project => project.id === run.projectId)?.path]
    .filter((path): path is string => Boolean(path && path !== "/")).sort((a, b) => b.length - a.length);
  const report = reportCommand(), entry = entryCommand();
  const projectTeam = config.projects.find(project => project.id === run.projectId)?.team;
  const commands = [...projectTeam?.checks ?? [], ...projectTeam?.setup ? [projectTeam.setup] : []].map(item => item.command)
    .filter(command => command.startsWith("/") && !roots.some(root => command.startsWith(root + "/"))).sort((a, b) => b.length - a.length);
  const scratch = new Set([member.scratchDirectory]);
  for (const prior of run.members ?? []) if (prior.cwd === member.cwd) scratch.add(prior.scratchDirectory);
  function guestText(text: string) {
    let value = text.replace(/^Repository graph checkpoint: .*$/gm, "")
      .replaceAll(report, node + " " + dist + "team-report.js")
      .replaceAll(entry, node + " " + dist + "team-entry.js");
    for (const path of scratch) if (path && path !== "/") value = mapRoot(value, path, SPRITE_SCRATCH);
    for (const command of commands) value = mapRoot(value, command, basename(command));
    for (const root of roots) if (!SPRITE_WORK.startsWith(root + "/")) value = mapRoot(value, root, SPRITE_WORK);
    return value;
  }
  const guestPrompt = provider === "codex" ? guestText(prompt)
    .replaceAll(codexSandboxInstructions, "")
    .replaceAll(codexMemberToolInstructions(false), "")
    .replaceAll(contextAccessInstructions(), "")
    .replaceAll(reportingInstructions("codex"),
      'Call inspect with {"op":"context"} to read the assigned context file. Pass each non-null next value as offset until you have read the full evidence. Use inspect for the committed diff, file list, file contents and literal search. To approve a review, read the entire unfiltered diff with {"op":"diff"} and every subsequent offset. Only inspect and report are available. Report any checks you cannot verify.\n\n' +
      'Call report once with {"report": <the report object specified above>}. End your turn when the tool accepts it. The host records the report only after your turn completes.')
    : guestText(prompt);
  const hostContext = { ...teamContext, cwd: SPRITE_WORK, scratchDirectory: SPRITE_SCRATCH };
  const overrides = team.role === "intent-checker" ? undefined : config.sprites?.members?.setup;
  const override = overrides && Object.hasOwn(overrides, run.projectId) ? overrides[run.projectId] : undefined;
  const commandFields: string[] = [];
  const visible = [guestPrompt];
  const guest = z.object({ context: z.json(), setup: teamCommandSchema.optional() }).parse(JSON.parse(JSON.stringify({
    context: hostContext, setup: override,
  }), (key, value) => {
    if (key.includes("/")) visible.push(key);
    if (value && typeof value.command === "string") {
      commandFields.push(value.command);
      if (Array.isArray(value.args)) for (const arg of value.args) if (typeof arg === "string") commandFields.push(arg);
    }
    if (typeof value !== "string") return value;
    let text = guestText(value);
    if (key === "command" && text.startsWith("/") && !text.startsWith(SPRITE_WORK + "/")) text = basename(text);
    visible.push(text);
    return text;
  }));
  const guestContext = guest.context;
  checkCredentials({ prompt: guestPrompt, ...guest });
  if (referencesHostPath(config, visible.join("\n"))) return;
  for (const field of commandFields) assertGuestPaths(field);
  const { configuredProject } = z.object({
    configuredProject: z.object({ setup: teamCommandSchema.optional() }).optional(),
  }).parse(guestContext);
  if (provider === "codex")
    launchProfile.args.push(...codexViewerArgs(run.baseCommit, member.baseCommit, guestContext));
  const authorityStamp: AuthorityStamp | undefined = "authorityStamp" in context ? context.authorityStamp : undefined;
  let provenance: PersistedProvenanceState | undefined;
  if ("provenanceEntries" in context && Array.isArray(context.provenanceEntries)) {
    const flow = new ProvenanceFlowState();
    for (const entry of context.provenanceEntries) flow.observe(entry);
    provenance = flow.toPersisted();
  }
  return { provider, profile: launchProfile, context, headless, codeMode, hooks, team, projectId: run.projectId,
    guestContext, setup: guest.setup ?? configuredProject?.setup, prompt: guestPrompt,
    ...(authorityStamp ? { authorityStamp } : {}), ...(provenance ? { provenance } : {}) };
}

export type SpritePlan = NonNullable<ReturnType<typeof spritePlan>>;

export function memberSpec(
  plan: SpritePlan,
  user: SpriteUser,
  connectors: SpritesConfig["connectors"],
  costContainment?: SpritesConfig["costContainment"],
) {
  const { provider, profile, hooks, team, codeMode, prompt, guestContext: context } = plan;
  const argv = provider === "codex" ? [profile.command, ...profile.args]
    : spriteArgv(provider, profile, prompt, team, hooks, plan.headless?.record.channel ? 1 : false, codeMode);
  const env: SpriteLaunchSpec["env"] = assignmentEnvironment(team, provider);
  addProjectIdToLaunchEnv(env, plan.projectId);
  const gateways: NonNullable<SpriteLaunchSpec["gateways"]> = [];
  if (provider === "claude") {
    if (!connectors.claude) throw new Error("Missing Claude Sprite connector");
    env.CLAUDE_CODE_OAUTH_TOKEN = "placeholder";
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    gateways.push({ env: "ANTHROPIC_BASE_URL", connector: connectors.claude });
  } else if (provider === "antigravity") {
    if (!connectors.agyCloudCode || !connectors.agyUserInfo) throw new Error("Missing Antigravity Sprite connectors");
    env.HTTPS_PROXY = "http://127.0.0.1:9";
    env.NO_PROXY = "127.0.0.1,localhost";
    gateways.push({ env: "CLOUD_CODE_URL", connector: connectors.agyCloudCode },
      { env: "USER_INFO_OVERRIDE_URL", connector: connectors.agyUserInfo, suffix: "/oauth2/v2/userinfo" });
  }
  for (const path of [SPRITE_WORK, SPRITE_TMP, SPRITE_SCRATCH, ...Object.values(env)]) if (path) assertGuestPaths(path);
  checkCredentials({ argv, env });
  const watchdog = resolveLaunchWatchdog(costContainment, provider);
  const spec = spriteLaunchSpecSchema.parse({
    argv, cwd: SPRITE_WORK, scratch: SPRITE_TMP, provider, env, gateways,
    ...DEFAULT_TERMINAL_SIZE, user, hookToken: randomBytes(32).toString("base64url"),
    watchdog,
  });
  return { spec, context };
}
