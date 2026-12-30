import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { realHostPath } from "./permission-shell.js";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { FEED_SPEEDS } from "@infinite/attention/feed";
import { HEX_32, isValidEd25519PublicKeyHex, LOWER_UUID } from "@infinite/remote/protocol";
import { agentProfileSchema, hostUsesSplitIdentity, missingTeamExecutionIdentity, profileUsesSplitIdentity, resolveEnvCommand, splitIdentityLauncher, type AgentProfile, type Config } from "./types.js";
import { ensureHostIdentityKey, readHostIdentityKey } from "./remote-host-key.js";
import { nodeRemoteCrypto } from "./remote-crypto.js";
import { assertRunnerDeployment, parseDeployment, runtimeSecurity } from "./deployment.js";
import { machineIdentity } from "./machine.js";
import { autonomyModeSchema } from "./autonomy.js";
import { projectSourceSchema, teamProjectSchema, teamCommandSchema, teamRetentionSchema, storageFloorSchema, teamLineupSchema } from "./team-types.js";
import { intakeConfigSchema } from "./intake-types.js";
import { missionLineupSchema } from "./mission-types.js";
import { evalHostSchema } from "./eval-config.js";
import { permissionAgentConfigSchema } from "./permission-agent-config.js";
import { customDriversSchema, defaultProviderRegistry, ProviderRegistry } from "./provider-registry.js";
import { validateDecisionDirectory } from "./permission-decision-keys.js";
import { mcpConfigSchema } from "./mcp-types.js";
import { egressConfigSchema } from "./egress.js";
import { MirroredProjects } from "./mirrored-projects.js";
import { spritesConfigSchema } from "./sprites/config.js";
import { memberTraceSettingsSchema } from "./member-traces.js";
import { ciSignalsSchema } from "./signals/ci-config.js";
import { auditConfigSchema } from "./audit/types.js";

declare module "./types.js" {
  interface Config {
    ciSignals?: z.input<typeof ciSignalsSchema>;
  }
}

export { hostUsesSplitIdentity, missingTeamExecutionIdentity, profileUsesSplitIdentity };
export const DEFAULT_HOOKS = { claude: true, codex: false } as const;
export const DEFAULT_REPORT_NAME = "Infinite";
export const reportName = (config: Config): string => config.linear?.reportName ?? DEFAULT_REPORT_NAME;
const nonNegative = z.number().min(0).finite();
const sessionProvider = z.enum(defaultProviderRegistry.sessionProviders);
export const usageConfigSchema = z.object({
  prices: z.record(z.string().min(1), z.object({ input: nonNegative, output: nonNegative, cacheRead: nonNegative.optional(), cacheWrite: nonNegative.optional() }).strict()).default({}),
  accounts: z.record(z.string().min(1), z.object({ kind: z.enum(["metered", "subscription"]), match: z.array(z.string().min(1)).default([]), planUsd: nonNegative.optional(), balance: z.object({ source: z.literal("deepseek"), apiKeyFile: z.string().refine(isAbsolute, "Balance key file must be absolute") }).strict().optional() }).strict()).default({}),
  budgets: z.partialRecord(sessionProvider, z.object({ usd: nonNegative, period: z.enum(["day", "week", "month"]).default("month") }).strict()).default({}),
}).strict();
export type UsageConfig = z.infer<typeof usageConfigSchema>;
export const machineLabelSchema = z.string().trim().min(1).max(80);

export const DEFAULT_FEED_TURNS_PER_HOUR = 60;
export const feedConfigSchema = z.object({
  surface: z.enum(["off", "on"]).optional(),
  enabled: z.boolean().optional(),
  speed: z.enum(FEED_SPEEDS).optional(),
  model: z.string().trim().min(1).max(100).optional(),
  apiKeyFile: z.string().refine(isAbsolute, "Feed key file must be absolute").optional(),
  baseUrl: z.url().refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return (local || url.protocol === "https:") && !url.username && !url.password && !url.search && !url.hash;
  }, "Use an HTTPS feed endpoint or HTTP on loopback").optional(),
  maxRepliesPerThread: z.number().int().min(1).max(100).optional(),
  maxTurnsPerHour: z.number().int().positive().default(DEFAULT_FEED_TURNS_PER_HOUR),
}).strict();
export type FeedConfig = z.input<typeof feedConfigSchema>;

const fusePeriodCeilingsSchema = z.object({
  tokens: z.number().int().min(1).max(1_000_000_000).optional(),
  listUsd: z.number().positive().max(1_000_000).optional(),
  spentUsd: z.number().positive().max(1_000_000).optional(),
}).strict();
const fuseCeilingsSchema = z.object({
  launchesPerHour: z.number().int().min(1).max(1000).optional(),
  day: fusePeriodCeilingsSchema.optional(),
  week: fusePeriodCeilingsSchema.optional(),
  unmeasuredTokenEstimate: z.number().int().min(1).max(10_000_000).optional(),
  unmeasuredUsdEstimate: z.number().positive().max(1000).optional(),
}).strict();
export const fuseConfigSchema = z.object({
  project: fuseCeilingsSchema.optional(),
  host: fuseCeilingsSchema.optional(),
  projects: z.record(z.string().min(1), fuseCeilingsSchema).optional(),
}).strict();
export type FuseConfig = z.infer<typeof fuseConfigSchema>;
export const continuityConfigSchema = z.object({
  wakeMinGapMinutes: z.number().int().min(0).max(1440).optional(),
  rotateIdleMinutes: z.number().int().min(0).max(10080).optional(),
  rotateContextTokens: z.number().int().min(0).max(10_000_000).optional(),
  rotateAttempts: z.number().int().min(0).max(1000).optional(),
}).strict();
export type ContinuityConfig = z.infer<typeof continuityConfigSchema>;
export const outcomeSettingsSchema = z.object({
  holdDays: z.number().int().min(1).max(365).optional(),
  retentionDays: z.number().int().min(30).max(3650).optional(),
}).strict();

export const githubBoundarySchema = z.object({
  proxyUrl: z.string().refine(value => {
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) && value.replace(/\/$/, "") === url.origin;
    } catch { return false; }
  }, "The GitHub proxy URL must be a bare loopback origin"),
  keyPath: z.string().refine(isAbsolute, "The GitHub grant key path must be absolute"),
}).strict();

export const reviewFeedbackConfigSchema = z.object({
  enabled: z.boolean().default(false),
  ownerLogin: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/, "Use a GitHub login").optional(),
  pollMinutes: z.number().int().min(1).max(1440).default(5),
}).strict().refine(value => !value.enabled || value.ownerLogin !== undefined, { message: "Review feedback needs the owner's GitHub login", path: ["ownerLogin"] });

export const codeModeLevelSchema = z.enum(["off", "scouts", "headless", "all"]);
const configSchema = z
  .object({
    linear: z.object({ apiKeyFile: z.string().refine(isAbsolute), endpoint: z.url().optional(), reportName: z.string().trim().min(1).max(40).regex(/^[A-Za-z][A-Za-z0-9 -]*$/).optional() }).strict().optional(),
    hostLoad: z.object({ minAvailableMemoryGiB: z.number().min(0).max(4096), maxLoadPerCpu: z.number().positive().max(64) }).strict().optional(),
    intake: intakeConfigSchema.optional(),
    sprites: spritesConfigSchema.optional(),
    mcp: mcpConfigSchema.optional(),
    codeMode: z.object({ claude: codeModeLevelSchema }).strict().optional(),
    teams: z.object({ workspaceDir: z.string().refine(isAbsolute), commandPrefix: teamCommandSchema.optional(), splitIdentity: z.boolean().optional(), lineup: teamLineupSchema.optional(), trustWorkspaces: z.boolean().optional(), publishHeads: z.boolean().default(true), stallMinutes: z.number().int().min(5).max(1440).optional(), checkMinutes: z.number().positive().max(240).optional(), retention: teamRetentionSchema.optional(), storageFloor: storageFloorSchema.optional(), outcomes: outcomeSettingsSchema.optional(), blackboard: z.object({ tools: z.boolean().optional() }).strict().optional(), memberTraces: memberTraceSettingsSchema.optional(), warmRepair: z.boolean().optional() }).strict().optional(),
    machine: z.object({ id: z.uuid(), label: machineLabelSchema }).strict().optional(),
    audit: auditConfigSchema.optional(),
    permissionAgent: permissionAgentConfigSchema.optional(),
    autonomy: z.object({ defaultMode: autonomyModeSchema.optional(), fuse: fuseConfigSchema.optional(), continuity: continuityConfigSchema.optional(), boundary: z.object({ egress: egressConfigSchema.optional(), github: githubBoundarySchema.optional() }).strict().optional() }).strict().optional(),
    cmux: z.object({ enabled: z.boolean(), command: z.string().min(1).optional(), hooksDir: z.string().refine(isAbsolute).optional() }).strict().optional(),
    remote: z.object({
      enabled: z.boolean(),
      hostKeyFile: z.string().refine(isAbsolute, "Remote host key file must be absolute").optional(),
      minProtocolVersion: z.union([z.literal(1), z.literal(2)]).optional(),
      allowLegacyV1: z.boolean().optional(),
      checkpointPublicKey: z.string().regex(HEX_32).refine(value => isValidEd25519PublicKeyHex(value, nodeRemoteCrypto), "Invalid checkpoint Ed25519 public key").optional(),
      relay: z.object({ url: z.url(), publicUrl: z.url().optional(), tokenFile: z.string().refine(isAbsolute) }).strict().optional(),
    }).strict().optional(),
    deployment: z.unknown().optional(),
    usage: usageConfigSchema.optional(),
    sync: z.object({ sharedGroup: z.boolean().optional(), homeDir: z.string().refine(isAbsolute).optional() }).strict().optional(),
    source: z.object({ mirrorDir: z.string().refine(isAbsolute).optional(), refreshMinutes: z.number().int().min(1).max(1440).optional(), remoteOverrides: z.record(z.string(), z.string()).optional() }).strict().optional(),
    github: z.object({ reviewFeedback: reviewFeedbackConfigSchema.optional() }).strict().optional(),
    ciSignals: ciSignalsSchema.optional(),
    eval: evalHostSchema.optional(),
    feed: feedConfigSchema.optional(),
    summaries: z.object({
      model: z.string().min(1).max(100),
      apiKeyFile: z.string().refine(isAbsolute, "Summary key file must be absolute"),
      baseUrl: z.url().default("https://api.openai.com"),
    }).strict().optional(),
    jev: z.object({
      apiKeyFile: z.string().refine(isAbsolute, "Jev key file must be absolute"),
      model: z.string().min(1).max(100).default("jev-latest"),
      baseUrl: z.url().default("https://api.typesafe.ai"),
      sessionReadings: z.boolean().default(true),
    }).strict().optional(),
    dictation: z.object({
      model: z.string().min(1).max(100).default("gpt-6-luna"),
      apiKeyFile: z.string().refine(isAbsolute, "Dictation key file must be absolute"),
      baseUrl: z.url().default("https://api.openai.com"),
    }).strict().optional(),
    repositoryBriefings: z.object({
      command: z.string().refine(isAbsolute, "Repository briefing command must be absolute"),
      args: z.array(z.string().max(4096)).default([]),
      runner: z.enum(["muse", "deepseek", "codex"]).optional(),
      model: z.string().min(1).max(100).optional(),
      automatic: z.boolean().default(true),
      intervalMs: z.number().int().min(100).default(5000),
      cooldownMs: z.number().int().min(0).default(60000),
      timeoutMs: z.number().int().min(10000).max(1800000).default(300000),
    }).strict().optional(),
    repositoryGraphs: z.object({
      command: z.string().max(4096).refine(isAbsolute, "Repository graph command must be absolute"),
      args: z.array(z.string().max(4096)).max(64).default([]),
      graphifyCommand: z.string().min(1).max(4096),
      cacheDir: z.string().max(4096).refine(isAbsolute, "Repository graph cache directory must be absolute"),
      projectIds: z.array(z.string().regex(/^[a-z0-9-]{1,80}$/)).max(100).optional(),
      timeoutMs: z.number().int().min(1000).max(300000).default(300000),
      debounceMs: z.number().int().min(0).max(60000).default(750),
      intervalMs: z.number().int().min(60000).max(7 * 24 * 60 * 60 * 1000).default(24 * 60 * 60 * 1000),
    }).strict().optional(),
    port: z.number().int().min(0).max(65535),
    origin: z.url(),
    browserSessions: z.boolean().optional(),
    stateDir: z.string(),
    runDir: z.string(),
    socketDir: z.string().min(1).optional(),
    keyFile: z.string(),
    environment: z.enum(["local", "cloud"]),
    enableDemo: z.boolean().default(false),
    maxSessions: z.number().int().min(1).max(100).default(24),
    tokens: z
      .array(
        z.object({
          id: z.string(),
          label: z.string(),
          role: z.enum(["owner", "controller", "viewer"]),
          hash: z.string().regex(/^[a-f0-9]{64}$/),
          directOnly: z.boolean().optional(),
        }),
      )
      .default([]),
    devices: z
      .array(
        z.object({
          id: z.string().regex(LOWER_UUID),
          label: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f-\x9f]+$/),
          role: z.enum(["owner", "controller", "viewer"]),
          publicKey: z.string().regex(HEX_32).refine(value => isValidEd25519PublicKeyHex(value, nodeRemoteCrypto), "Invalid Ed25519 public key"),
          minProtocolVersion: z.union([z.literal(1), z.literal(2)]),
          createdAt: z.string().refine(value => Number.isFinite(Date.parse(value)), "Invalid createdAt timestamp"),
          enrolledVia: z.enum(["cli", "ticket", "v1-upgrade"]).optional(),
          ticketId: z.string().regex(LOWER_UUID).optional(),
        }).strict(),
      )
      .optional(),
    projects: z
      .array(
        z.object({
          id: z.string().regex(/^[a-z0-9-]+$/),
          name: z.string(),
          path: z.string(),
          team: teamProjectSchema.optional(),
          linear: z.object({ teamId: z.uuid(), projectId: z.uuid().optional() }).strict().optional(),
          source: projectSourceSchema.optional(),
        }),
      )
      .min(1),
    agents: z.partialRecord(sessionProvider, agentProfileSchema).default({}),
    customDrivers: customDriversSchema.optional(),
    attention: z
      .object({
        idleAfterMs: z.number().int().min(1000).max(600000).default(20000),
        limitConfirmMs: z.number().int().min(1000).max(600000).default(30000),
        hooks: z
          .object({
            claude: z.boolean().default(DEFAULT_HOOKS.claude),
            codex: z.boolean().default(DEFAULT_HOOKS.codex),
          })
          .default(DEFAULT_HOOKS),
      })
      .optional(),
    push: z
      .object({
        enabled: z.boolean().default(false),
        accessTokenFile: z.string().optional(),
        endpoint: z.url().default("https://exp.host/--/api/v2/push/send"),
        detail: z.enum(["minimal", "full"]).default("minimal"),
        events: z
          .array(z.enum(["needs-you", "turn-finished", "exited", "recording-error", "goal-started", "goal-finished", "goal-stuck", "goal-cancelled", "team-started", "team-finished", "team-stuck", "team-cancelled", "team-blocked", "host-storage", "autonomy-interrupt", "main-check", "sprites-hold"]))
          .default(["needs-you", "recording-error", "goal-started", "goal-finished", "goal-stuck", "goal-cancelled", "team-started", "team-finished", "team-stuck", "team-cancelled", "host-storage", "autonomy-interrupt", "main-check", "sprites-hold"]),
        quietAutonomous: z.boolean().optional(),
        registrationDays: z.number().int().min(7).max(365).default(90),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((config, context) => {
    const owners = config.tokens.filter(t => t.role === "owner").length + (config.devices ?? []).filter(d => d.role === "owner").length;
    if (owners < 1) {
      context.addIssue({ code: "custom", path: ["tokens"], message: "Configure at least one owner device in tokens or devices" });
    }
    const seenIds = new Set<string>();
    for (const token of config.tokens) {
      if (seenIds.has(token.id)) context.addIssue({ code: "custom", path: ["tokens"], message: `Duplicate device id: ${token.id}` });
      seenIds.add(token.id);
    }
    const seenKeys = new Set<string>();
    for (const device of config.devices ?? []) {
      if (seenIds.has(device.id)) context.addIssue({ code: "custom", path: ["devices"], message: `Duplicate device id: ${device.id}` });
      seenIds.add(device.id);
      if (seenKeys.has(device.publicKey)) context.addIssue({ code: "custom", path: ["devices"], message: "Duplicate device publicKey" });
      seenKeys.add(device.publicKey);
    }
    const user = config.permissionAgent?.isolation?.user;
    if (!user) return;
    const reject = (message: string) => context.addIssue({ code: "custom", path: ["permissionAgent", "isolation", "user"], message });
    let host: string | undefined;
    try { host = userInfo().username; } catch {}
    if ([host, process.env.USER, process.env.LOGNAME].includes(user))
      return reject("The permission reviewer must use a different account from the host");

    const launches: Record<string, AgentProfile | undefined> = {
      "teams.commandPrefix": config.teams?.commandPrefix,
      "eval.member.prefix": config.eval?.member?.prefix,
      "eval.grader.prefix": config.eval?.grader?.prefix,
      repositoryBriefings: config.repositoryBriefings,
      repositoryGraphs: config.repositoryGraphs,
    };
    for (const [name, profile] of Object.entries(config.agents)) launches[`agents.${name}`] = profile;
    for (const [name, profile] of Object.entries(config.customDrivers ?? {})) launches[`customDrivers.${name}`] = profile;
    for (const [name, profile] of Object.entries(config.eval?.member?.agents ?? {})) launches[`eval.member.agents.${name}`] = profile;
    for (const [id, setup] of Object.entries(config.sprites?.members?.setup ?? {})) launches[`sprites.members.setup.${id}`] = setup;
    for (const [index, { team }] of config.projects.entries()) {
      if (!team) continue;
      const path = `projects[${index}].team`;
      launches[`${path}.setup`] = team.setup;
      launches[`${path}.eval.focusedTest`] = team.eval?.focusedTest;
      team.checks.forEach((check, i) => { launches[`${path}.checks[${i}]`] = check; });
      team.eval?.guardChecks?.forEach((check, i) => { launches[`${path}.eval.guardChecks[${i}]`] = check; });
    }
    for (const [path, argv] of [
      ["sprites.agyTokenCommand", config.sprites?.agyTokenCommand],
      ["sprites.golden.agy.installer", config.sprites?.golden?.agy?.installer],
    ] as const) {
      if (argv?.length) launches[path] = { command: argv[0], args: argv.slice(1) };
    }
    for (const [path, profile] of Object.entries(launches)) {
      if (!profile) continue;
      const problem = reviewerAccountConflict(user, path, profile.command, profile.args)
        ?? (profile.appServerCommand && reviewerAccountConflict(user, `${path}.appServerCommand`, profile.appServerCommand, profile.appServerArgs));
      if (problem) return reject(problem);
    }
  });

function reviewerAccountConflict(user: string, path: string, command: string, args?: readonly string[]): string | undefined {
  const launch = resolveEnvCommand(command, args);
  if (!launch) return `Cannot resolve an env launch in ${path} to verify the permission reviewer account`;
  const name = splitIdentityLauncher(launch.command);
  if (!name) return;
  const conflict = `The permission reviewer must use a different account from every ${name} target`;
  if (name === "su") {
    for (let i = 0; i < launch.args.length; i++) {
      const arg = launch.args[i];
      if (arg === "--") return launch.args[i + 1] === user ? conflict : undefined;
      if (!arg.startsWith("-")) return arg === user ? conflict : undefined;
      if (["-c", "--command", "--session-command", "-s", "--shell", "-g", "--group", "-G", "--supp-group", "-w", "--whitelist-environment"].includes(arg)) i++;
    }
    return;
  }
  for (const [index, arg] of launch.args.entries()) {
    if (arg === "--") break;
    const long = (name === "sudo" ? /^--(?:u|us|use|user)(?:=(.*))?$/ : /^--user(?:=(.*))?$/).exec(arg);
    const short = /^-[AbBEHikNnPSs]*u(.*)$/.exec(arg);
    if (!long && !short) continue;
    const target = long?.[1] ?? (short?.[1] || launch.args[index + 1]);
    if (target === user) return conflict;
    if (!target) continue;
    const numeric = name === "sudo" ? /^#\d+$/.test(target) : (name === "doas" || name === "run0") && /^#?\d+$/.test(target);
    if (numeric) return `Use named ${name} targets instead of numeric UIDs in ${path} with permissionAgent.isolation`;
  }
}

export const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");
function realOrResolved(path: string) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function credentialInside(directory: string, file: string) {
  const rel = relative(directory, file);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

export function validateReviewerDirectory(config: Config) {
  validateDecisionDirectory(config);
  const reviewer = config.permissionAgent?.nanocode;
  if (!reviewer) return;
  const parent = dirname(reviewer.authFile);
  const actual = realHostPath(parent);
  const binary = realHostPath(reviewer.binaryPath);
  const overlaps = (a: string, b: string) => credentialInside(a, b) || credentialInside(b, a);
  const directories = [homedir(), config.sync?.homeDir, config.stateDir, config.runDir, config.socketDir,
    config.teams?.workspaceDir, ...config.projects.flatMap(project => [project.path, project.teamworkDir])];
  if (!actual || !binary || actual.toLowerCase().split("/").includes(".codex") || directories.some(directory => {
    if (!directory) return false;
    const physical = realHostPath(directory);
    return !physical || overlaps(parent, directory) || overlaps(reviewer.binaryPath, directory)
      || overlaps(actual, physical) || overlaps(binary, physical);
  })) {
    throw new Error("Use a dedicated Nanocode login directory outside Codex. Keep it and the reviewer binary separate from home, runtime, workspace and project directories.");
  }
}

export function validateSpritesTokenPath(config: Config) {
  if (!config.sprites) return;
  const { tokenPath } = config.sprites;
  const actual = realOrResolved(tokenPath);
  for (const directory of [config.stateDir, ...config.projects.map(project => project.path)]) {
    if (credentialInside(directory, tokenPath) || credentialInside(realOrResolved(directory), actual))
      throw new Error("sprites.tokenPath must be outside stateDir and project directories");
  }
}

export function assertPrivateCredentialFile(config: Config, file: string, message: string): void {
  try {
    if (!isAbsolute(file) || (statSync(file).mode & 0o777) !== 0o600 || !statSync(file).isFile()) throw new Error();
    const actual = realpathSync(file);
    for (const directory of [config.stateDir, config.runDir, config.socketDir, config.teams?.workspaceDir, ...config.projects.flatMap(project => [project.path, project.teamworkDir])].filter((value): value is string => Boolean(value))) {
      if (credentialInside(realOrResolved(directory), actual)) throw new Error();
    }
  } catch { throw new Error(message); }
}
export function validateLinearConfig(config: Config) {
  if (config.projects.some(project => project.linear) && !config.linear)
    throw new Error("Linear projects require a host credential configuration");
  if (!config.linear) return;
  const endpoint = new URL(config.linear.endpoint ?? "https://api.linear.app/graphql");
  const local = config.environment === "local" && endpoint.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
  if ((!local && endpoint.href !== "https://api.linear.app/graphql") || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/graphql")
    throw new Error("Linear requires its official HTTPS endpoint; loopback HTTP is allowed for local development");
  const message = "Linear API key must be a nonempty private 0600 file outside runtime state and project workspaces";
  try {
    assertPrivateCredentialFile(config, config.linear.apiKeyFile, message);
    const credential = readFileSync(config.linear.apiKeyFile, "utf8").trim();
    if (!credential || credential.length > 4096 || /\s/.test(credential)) throw new Error();
  } catch { throw new Error(message); }
}
const SLACK_OFFICIAL_ENDPOINT = "https://slack.com/api";
export function validateIntakeConfig(config: Config): void {
  const intake = config.intake;
  if (!intake) return;
  if (!config.linear) throw new Error("Intake requires a host Linear credential");
  if (intake.requireSlackThread && !intake.slack) throw new Error("requireSlackThread needs intake.slack");
  if (intake.linear.commentsMirrorToSlack && !intake.slack) throw new Error("commentsMirrorToSlack needs intake.slack");
  const slack = intake.slack;
  if (intake.linear.admitIssues === false && !slack?.directRequests && !config.mcp) throw new Error("admitIssues false needs intake.slack.directRequests or mcp");
  if (slack?.answerQuestions && !slack.directRequests) throw new Error("answerQuestions needs intake.slack.directRequests");
  if (slack?.requestChannelIds?.length && !slack.directRequests) throw new Error("requestChannelIds needs intake.slack.directRequests");
  if (slack?.ownerOnlyInJoinedChannels && !slack.directRequests) throw new Error("ownerOnlyInJoinedChannels needs intake.slack.directRequests");
  if (slack?.classify && !slack.answerQuestions) throw new Error("classify needs intake.slack.answerQuestions");
  if (slack?.classify && !config.jev) throw new Error("classify needs the jev block");
  if (slack) {
    if (intake.requireSlackThread && intake.linear.admitIssues !== false && !slack.linearAgentUserId) throw new Error("requireSlackThread needs intake.slack.linearAgentUserId");
    if (slack.bindByMention && intake.requireSlackThread) throw new Error("bindByMention cannot be used with requireSlackThread");
    const tokenMessage = "Slack token must be a nonempty private 0600 file outside runtime state and project workspaces";
    for (const file of [slack.appTokenFile, slack.botTokenFile]) {
      assertPrivateCredentialFile(config, file, tokenMessage);
      try {
        const token = readFileSync(file, "utf8").trim();
        if (!token || token.length > 4096 || /\s/.test(token)) throw new Error();
      } catch { throw new Error(tokenMessage); }
    }
    const endpoint = new URL(slack.endpoint ?? SLACK_OFFICIAL_ENDPOINT);
    const local = config.environment === "local" && endpoint.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
    if ((!local && endpoint.href !== SLACK_OFFICIAL_ENDPOINT) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
      throw new Error("Slack requires its official HTTPS endpoint; loopback HTTP is allowed for local development");
  }
  const answerProjectId = intake.mission.answerProjectId;
  if (answerProjectId && !config.projects.some(project => project.id === answerProjectId))
    throw new Error("intake.mission.answerProjectId must name a configured project");
  if (config.teams?.lineup) {
    const lineup = missionLineupSchema.safeParse(config.teams.lineup);
    if (!lineup.success) throw new Error(lineup.error.issues[0]?.message ?? "Intake requires a strong Claude Code or Antigravity coordinator and a strong reviewer");
  }
}
function validateMcpCredentials(config: Config): void {
  if (!config.mcp) return;
  mcpConfigSchema.parse(config.mcp);
  if (!config.linear || !config.intake) throw new Error("MCP requires host Linear and intake configuration");
  if (config.mcp.port !== 0 && config.mcp.port === config.port) throw new Error("MCP requires a separate port");
  for (const connector of config.mcp.connectors) {
    if (config.tokens.some(token => token.hash === connector.tokenHash)) throw new Error("MCP credentials must differ from device credentials");
  }
}
export function validateMcpConfig(config: Config): void {
  validateMcpCredentials(config);
  for (const connector of config.mcp?.connectors ?? []) {
    if (connector.projectIds.some(id => !config.projects.some(project => project.id === id))) throw new Error("MCP grants must name configured projects");
  }
}
export function configuredClaudeCodeMode(value: unknown) {
  return configSchema.parse(value).codeMode?.claude ?? "off";
}
type LoadedConfig = Config & { customDrivers?: z.infer<typeof customDriversSchema> };
export function readConfig(file: string, options?: { generateHostKey?: boolean; allowMissingHostKey?: boolean }): { config: LoadedConfig; key: Buffer; providerRegistry?: ProviderRegistry } {
  const parsed = configSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  for (const id of Object.keys(parsed.autonomy?.fuse?.projects ?? {})) {
    if (!parsed.projects.some(project => project.id === id)) throw new Error("Fuse limits name a project that is not configured");
  }
  const config = parsed as LoadedConfig;
  config.deployment = parseDeployment(config.deployment);
  validateReviewerDirectory(config);
  validateLinearConfig(config);
  validateSpritesTokenPath(config);
  validateMcpCredentials(config);
  validateIntakeConfig(config);
  if (config.feed?.apiKeyFile)
    assertPrivateCredentialFile(config, config.feed.apiKeyFile, "Feed key file must be private (0600) and outside runtime state and project workspaces");
  assertRunnerDeployment({ ...config, agents: { ...config.agents, ...config.customDrivers } });
  for (const path of [
    config.stateDir,
    config.runDir,
    ...(config.socketDir !== undefined ? [config.socketDir] : []),
    config.keyFile,
    ...config.projects.map((p) => p.path),
  ]) {
    if (!isAbsolute(path))
      throw new Error("Configuration paths must be absolute");
  }
  const rel = relative(resolve(config.stateDir), resolve(config.keyFile));
  if (!rel.startsWith("..") && !isAbsolute(rel))
    throw new Error("Keep the encryption key outside the state directory");
  const mode = statSync(config.keyFile).mode & 0o777;
  if ((mode & 0o077) !== 0)
    throw new Error(
      "Encryption key must not be readable by other users (chmod 600)",
    );
  if (config.push?.enabled && config.push.accessTokenFile) {
    const file = config.push.accessTokenFile;
    const message =
      "Push access token file must be absolute, outside stateDir, chmod 600";
    if (!isAbsolute(file)) throw new Error(message);
    const fileRel = relative(resolve(config.stateDir), resolve(file));
    if (!fileRel.startsWith("..") && !isAbsolute(fileRel))
      throw new Error(message);
    if ((statSync(file).mode & 0o777) !== 0o600) throw new Error(message);
    if (!readFileSync(file, "utf8").trim()) throw new Error(message);
  }
  if (config.jev) {
    const file = config.jev.apiKeyFile;
    const message = "Jev API key must be a private 0600 file outside runtime state and project workspaces";
    if (!isAbsolute(file)) throw new Error(message);
    const info = statSync(file);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600) throw new Error(message);
    const actual = realpathSync(file);
    for (const directory of [config.stateDir, config.runDir, config.socketDir, config.teams?.workspaceDir, ...config.projects.flatMap(project => [project.path, project.teamworkDir])].filter((value): value is string => Boolean(value))) {
      if (credentialInside(realOrResolved(directory), actual)) throw new Error(message);
    }
  }
  const key = readFileSync(config.keyFile);
  if (key.length !== 32)
    throw new Error("Encryption key must contain exactly 32 random bytes");
  config.machine = machineIdentity(config, key);
  if ((config.cmux?.enabled || config.remote?.enabled) && config.deployment?.mode !== "single-tenant")
    throw new Error("Machine access and cmux require a single-tenant host");
  if (config.remote?.enabled) {
    if (options?.generateHostKey) ensureHostIdentityKey(config);
    else if (!options?.allowMissingHostKey) readHostIdentityKey(config);
  }
  if (config.remote?.relay) {
    if (!config.remote.enabled) throw new Error("Enable remote access before configuring a relay");
    const relay = new URL(config.remote.relay.url);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(relay.hostname);
    if (!(relay.protocol === "https:" || (loopback && relay.protocol === "http:")) || relay.username || relay.password || relay.search || relay.hash || relay.pathname !== "/")
      throw new Error("Relay must be a bare HTTPS origin (HTTP is allowed for loopback development)");
    if (config.remote.relay.publicUrl) {
      const publicRelay = new URL(config.remote.relay.publicUrl);
      const publicLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(publicRelay.hostname);
      if (!(publicRelay.protocol === "https:" || (publicLoopback && publicRelay.protocol === "http:")) || publicRelay.username || publicRelay.password || publicRelay.search || publicRelay.hash || publicRelay.pathname !== "/")
        throw new Error("Relay publicUrl must be a bare HTTPS origin (HTTP is allowed for loopback development)");
    }
    const file = config.remote.relay.tokenFile;
    const rel = relative(resolve(config.stateDir), resolve(file));
    if ((!rel.startsWith("..") && !isAbsolute(rel)) || (statSync(file).mode & 0o777) !== 0o600)
      throw new Error("Relay registration key must be private and outside the state directory");
    if (!/^[A-Za-z0-9_-]{32,200}$/.test(readFileSync(file, "utf8").trim())) throw new Error("Invalid relay registration key");
  }
  const origin = new URL(config.origin);
  if (config.environment === "cloud" && origin.protocol !== "https:")
    throw new Error("Cloud clients require an HTTPS origin");
  if (
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    origin.username ||
    origin.password
  )
    throw new Error("Origin must be a bare HTTP(S) origin");
  if (!["http:", "https:"].includes(origin.protocol))
    throw new Error("Invalid origin protocol");
  if (config.mcp) {
    const effective = structuredClone(config);
    if (runtimeSecurity(effective.deployment).tenancy === "single-tenant") new MirroredProjects(effective, key);
    validateMcpConfig(effective);
  }
  return { config, key, ...(config.customDrivers && { providerRegistry: new ProviderRegistry(config.customDrivers) }) };
}
