import { codexLaunchOptions } from "./ceilings.js";
import { tomlString } from "./launch.js";
import { sudoShape } from "./sudo-profile.js";
import type { TeamAssignment } from "./team-types.js";
import type { AgentProfile, Provider } from "./types.js";

export const CODEX_MEMBER_PERMISSIONS = "infinite_member";

const CONTEXT_FILE = ".git/infinite-team-context.json";
const REMOTE_LISTING_FLAGS = ["", "--heads ", "--branches ", "--tags ", "--refs "];
const BYPASS_FLAGS = new Set(["--dangerously-bypass-approvals-and-sandbox", "--yolo", "--approve-for-me"]);

export function deliveryReadRules(cwd: string): string[] {
  const absolute = cwd.startsWith("/") && /^[A-Za-z0-9_./-]+$/.test(cwd);
  return [
    `Read(./${CONTEXT_FILE})`,
    ...(absolute ? [`Read(/${cwd}/${CONTEXT_FILE})`] : []),
    `Bash(cat ${CONTEXT_FILE})`,
    ...REMOTE_LISTING_FLAGS.map(flags => `Bash(git ls-remote ${flags}https://github.com/*)`),
    "Bash(gh pr view:*)",
    "Bash(gh pr list:*)",
    "Bash(gh pr checks:*)",
  ];
}

function codexMemberArgs(args: readonly string[], role: TeamAssignment["role"], scratch: string): string[] | undefined {
  if (args.some(arg => BYPASS_FLAGS.has(arg))) return undefined;
  if (role === "implementer" || role === "integrator") return [...args, "--add-dir", scratch];
  const drop = new Set<number>();
  let workspaceWrite = false;
  let networkAccess = false;
  for (const option of codexLaunchOptions(args)) {
    const mode = option.kind === "sandbox" || option.key === "sandbox_mode";
    if (mode || (option.kind === "config" && option.key === "default_permissions")) {
      for (let index = option.start; index < option.end; index++) drop.add(index);
      if (mode && option.value === "workspace-write") workspaceWrite = true;
    } else if (option.key === "sandbox_workspace_write.network_access" && option.value === "true") networkAccess = true;
  }
  return [
    ...args.filter((_, index) => !drop.has(index)),
    "-c", `default_permissions=${tomlString(CODEX_MEMBER_PERMISSIONS)}`,
    "-c", `permissions.${CODEX_MEMBER_PERMISSIONS}.filesystem={":root"="read",${tomlString(scratch)}="write"}`,
    ...(workspaceWrite && networkAccess ? ["-c", `permissions.${CODEX_MEMBER_PERMISSIONS}.network.enabled=true`] : []),
  ];
}

export function memberLaunchProfile(provider: Provider, profile: AgentProfile, role: TeamAssignment["role"], cwd: string, scratch: string): AgentProfile {
  if (role === "permission-coordinator" || role === "mission-coordinator") return profile;
  if (provider === "claude") {
    return role === "delivery" ? { ...profile, args: [...profile.args, "--allowedTools", ...deliveryReadRules(cwd)] } : profile;
  }
  if (provider !== "codex") return profile;
  if (!/(^|\/)sudo$/.test(profile.command)) {
    const args = codexMemberArgs(profile.args, role, scratch);
    return args ? { ...profile, args } : profile;
  }
  const shape = sudoShape(profile.args);
  if (!shape.ok) return profile;
  const args = codexMemberArgs(shape.providerArgs, role, scratch);
  return args ? { ...profile, args: [...shape.options, "--", shape.executable, ...args] } : profile;
}
