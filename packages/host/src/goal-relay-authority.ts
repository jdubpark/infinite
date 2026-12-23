import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { headlessLaunch } from "./launch.js";
import { assertGuestPaths, checkCredentials } from "./sprites/guest-input.js";
import type { SpritePlan } from "./sprites/member-spec.js";
import type { TeamPermissionAgent } from "./team-permission-agent.js";
import { currentPermissions, type TeamMember, type TeamRun } from "./team-types.js";
import type { Stored } from "./teams.js";
import type { AgentProfile, Config } from "./types.js";

export type RelayPermissions = Pick<TeamPermissionAgent, "relayAuthority">;
export type RelayPermissionHost = { readonly relayPermissions: RelayPermissions };
type Prior = Pick<Stored, "run" | "relayAuthorityDigest" | "unfencedAnswers">;

export function relayAuthority(config: Config, projectId: string, permissions?: RelayPermissions, previous: readonly string[] = []) {
  const policy = config.projects.find(item => item.id === projectId)?.team?.permissions;
  if (!policy || !permissions || !isDeepStrictEqual(currentPermissions(policy), policy)) return;
  try {
    checkCredentials(policy);
    assertGuestPaths(policy.scope);
    const digest = permissions.relayAuthority(projectId, previous);
    return digest && /^[a-f0-9]{64}$/.test(digest) ? digest : undefined;
  } catch { return; }
}

export function permissionHistory(config: Config, projectId: string, permissions: RelayPermissions | undefined, history: readonly Prior[]) {
  const policy = config.projects.find(item => item.id === projectId)?.team?.permissions;
  const digest = policy && relayAuthority(config, projectId, permissions, history.map(item => item.run.id));
  if (policy && !digest) return false;
  return history.every(({ run, relayAuthorityDigest, unfencedAnswers }) =>
    run.projectId === projectId && isDeepStrictEqual(run.permissions, policy) && relayAuthorityDigest === digest &&
    !unfencedAnswers?.length && !run.permissionsRevokedAt && !run.permissionRecovery && !run.permissionDecisions?.length &&
    !run.permissionAgentDecisions?.length && !run.members.some(member => member.role === "permission-coordinator" || member.permissionBlocked));
}

export function relayPermissionProfile(provider: SpritePlan["provider"], profile: AgentProfile) {
  if (profile.args.some(arg => /^(?:--(?:allow-)?dangerously-skip-permissions|--yolo|--allowedTools|--allowed-tools)(?:=|$)/.test(arg))) return false;
  if (provider !== "claude") return true;
  const mode = profile.args.findIndex(arg => arg === "--permission-mode" || arg.startsWith("--permission-mode="));
  return mode === -1 || profile.args[mode] === "--permission-mode=default" ||
    profile.args[mode] === "--permission-mode" && profile.args[mode + 1] === "default";
}

const authority = z.object({ authority: z.object({ permissions: z.unknown() }) });

export function relayPermissionPlan(run: Pick<TeamRun, "permissions">, role: TeamMember["role"], plan: SpritePlan) {
  if (!run.permissions) return true;
  if (role !== "intent-checker") {
    const guest = authority.safeParse(plan.guestContext);
    if (!guest.success || !isDeepStrictEqual(guest.data.authority.permissions, run.permissions)) return false;
  }
  if (role === "scout" || plan.provider !== "claude") return true;
  const shape = headlessLaunch(plan.provider, plan.profile, true);
  return !shape.headless || !shape.unservable && plan.headless?.record.channel === true;
}
