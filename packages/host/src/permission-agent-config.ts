import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { z } from "zod";
import { claudeTeamModelProfileSchema, teamModelProfileSchema, type TeamModelProfile } from "./team-types.js";

export const DEFAULT_MAX_MISS_RATE = 0.05;
export const DEFAULT_MIN_CASES = 100;

const absolutePath = z.string().refine(path => isAbsolute(path) && normalize(path) === path && !path.includes("\0"), "Use an absolute normalized path");
const reviewerIsolation = z.strictObject({
  user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).refine(user => user !== "root", "The permission reviewer cannot run as root"),
  launcherDir: absolutePath,
  workRoot: absolutePath,
});
export type ReviewerIsolationConfig = z.infer<typeof reviewerIsolation>;

const decisionReview = z.strictObject({
  mode: z.enum(["pilot", "live"]),
  googleKeyFile: absolutePath,
  jevKeyFile: absolutePath,
}).refine(value => value.googleKeyFile !== value.jevKeyFile && dirname(value.googleKeyFile) === dirname(value.jevKeyFile),
  "Use two distinct decision keys in one dedicated directory");
export type DecisionReviewConfig = z.infer<typeof decisionReview>;

const nanocodeReviewer = z.strictObject({
  binaryPath: absolutePath,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  authFile: absolutePath.refine(path => basename(path).toLowerCase() !== "auth.json" && !dirname(path).toLowerCase().split("/").includes(".codex"), "Use a dedicated reviewer file, separate from Codex auth.json"),
});
export type NanocodeReviewerConfig = z.infer<typeof nanocodeReviewer>;

const nanocodeProfile = claudeTeamModelProfileSchema.pick({ id: true, label: true }).extend({
  provider: z.literal("nanocode"),
  model: z.string().regex(/^gpt-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$/),
  effort: z.enum(["low", "medium", "high", "xhigh"]),
});
const strongProfile = z.union([teamModelProfileSchema, nanocodeProfile]);
export type PermissionProfile = TeamModelProfile | (z.infer<typeof nanocodeProfile> & { sha256: string });

export const permissionAgentConfigSchema = z.object({
  retireLegacyCoordinator: z.boolean().optional(),
  decisionReview: decisionReview.optional(),
  isolation: reviewerIsolation.optional(),
  light: teamModelProfileSchema.optional(),
  nanocode: nanocodeReviewer.optional(),
  strong: z.array(strongProfile).min(1).max(8).optional(),
  maxMissRate: z.number().min(0).max(1).default(DEFAULT_MAX_MISS_RATE),
  minCases: z.number().int().min(1).max(100_000).default(DEFAULT_MIN_CASES),
  releaseCommands: z.array(z.array(z.string().min(1).max(200)).min(1).max(8)).max(64).optional(),
}).strict().superRefine((block, context) => {
  if (!block.nanocode && block.strong?.some(profile => profile.provider === "nanocode")) {
    context.addIssue({ code: "custom", path: ["nanocode"], message: "A strong Nanocode profile requires permissionAgent.nanocode" });
  }
  if (block.decisionReview && (!block.strong?.some(profile => profile.provider === "claude") || !block.strong.some(profile => profile.provider === "nanocode"))) {
    context.addIssue({ code: "custom", path: ["decisionReview"], message: "Decision review requires strong Claude and Nanocode reviewers" });
  }
  const ids = new Set<string>();
  for (const [index, profile] of (block.strong ?? []).entries()) {
    if (ids.has(profile.id)) context.addIssue({ code: "custom", path: ["strong", index, "id"], message: "Strong profile IDs must be unique" });
    ids.add(profile.id);
  }
});
export type PermissionAgentConfig = z.infer<typeof permissionAgentConfigSchema>;

export interface PermissionAgentSettings {
  retireLegacyCoordinator?: boolean;
  decisionReview?: DecisionReviewConfig;
  isolation?: ReviewerIsolationConfig;
  light?: TeamModelProfile;
  strong: PermissionProfile[];
  maxMissRate: number;
  minCases: number;
}

const RELEASE_MARKER = ".infinite-release.json";

export function protectedInstallPath(installRoot: string, marked = isMarkedRelease(installRoot)): string {
  if (!marked) return installRoot;
  const container = dirname(installRoot);
  return container === "/" ? installRoot : container;
}

function isMarkedRelease(installRoot: string): boolean {
  try {
    return lstatSync(join(installRoot, RELEASE_MARKER)).isFile();
  } catch {
    return false;
  }
}

export function permissionAgentSettings(config: {
  permissionAgent?: Partial<PermissionAgentConfig>;
  teams?: { lineup?: { permissionReviewer?: TeamModelProfile } };
}): PermissionAgentSettings {
  const block = config.permissionAgent;
  return {
    retireLegacyCoordinator: block?.retireLegacyCoordinator === true,
    ...(block?.decisionReview ? { decisionReview: block.decisionReview } : {}),
    ...(block?.isolation ? { isolation: block.isolation } : {}),
    light: block?.light ?? config.teams?.lineup?.permissionReviewer,
    strong: (block?.strong ?? []).map(profile => {
      if (profile.provider !== "nanocode") return profile;
      if (!block?.nanocode) throw new Error("A strong Nanocode profile requires permissionAgent.nanocode");
      return { ...profile, sha256: block.nanocode.sha256 };
    }),
    maxMissRate: block?.maxMissRate ?? DEFAULT_MAX_MISS_RATE,
    minCases: block?.minCases ?? DEFAULT_MIN_CASES,
  };
}

export function hostProtectedPaths(config: {
  stateDir: string; runDir: string; socketDir?: string; keyFile: string;
  agents: Partial<Record<string, { command: string; args: string[]; appServerCommand?: string }>>;
  teams?: { commandPrefix?: { command: string } };
  permissionAgent?: { nanocode?: NanocodeReviewerConfig; isolation?: ReviewerIsolationConfig; decisionReview?: DecisionReviewConfig };
  cmux?: { hooksDir?: string };
}, installRoot: string, extra: readonly string[] = []): string[] {
  const paths = [config.stateDir, config.runDir, config.socketDir, config.keyFile, protectedInstallPath(installRoot), config.cmux?.hooksDir, config.teams?.commandPrefix?.command, ...extra];
  const reviewer = config.permissionAgent?.nanocode;
  if (reviewer) paths.push(reviewer.binaryPath, dirname(reviewer.authFile));
  const decisions = config.permissionAgent?.decisionReview;
  if (decisions) paths.push(dirname(decisions.googleKeyFile));
  const isolation = config.permissionAgent?.isolation;
  if (isolation) paths.push(isolation.launcherDir, isolation.workRoot);
  for (const profile of Object.values(config.agents)) {
    if (!profile) continue;
    paths.push(profile.command, profile.appServerCommand);
    const boundary = profile.args.indexOf("--");
    if (/(^|\/)sudo$/.test(profile.command) && boundary >= 0) paths.push(profile.args[boundary + 1]);
  }
  return [...new Set(paths.filter((path): path is string => typeof path === "string" && path.startsWith("/")).map(path => path.replace(/\/+$/, "") || "/"))]
    .filter(path => path !== "/");
}

export function profileIdentity(profile: PermissionProfile): { provider: string; model: string; effort?: string; variant?: string; sha256?: string } {
  if (profile.provider === "nanocode") {
    return { provider: profile.provider, model: profile.model, effort: profile.effort, sha256: profile.sha256 };
  }
  return profile.provider === "opencode"
    ? { provider: profile.provider, model: profile.model, ...(profile.variant ? { variant: profile.variant } : {}) }
    : { provider: profile.provider, model: profile.model, effort: profile.effort };
}
