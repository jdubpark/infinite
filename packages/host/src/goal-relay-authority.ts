import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { headlessLaunch } from "./launch.js";
import { assertGuestPaths, checkCredentials } from "./sprites/guest-input.js";
import type { SpritePlan } from "./sprites/member-spec.js";
import type { TeamPermissionAgent } from "./team-permission-agent.js";
import type { TeamMember } from "./team-types.js";
import type { Stored } from "./teams.js";
import type { AgentProfile, Config } from "./types.js";

export type RelayPermissions = Pick<TeamPermissionAgent, "relayAuthority" | "relayAuthorityRequired"> &
  Partial<Pick<TeamPermissionAgent, "relayPublicationClear">>;
export type RelayPermissionHost = { readonly relayPermissions: RelayPermissions };
type Prior = Pick<Stored, "run" | "relayAuthorityDigest" | "unfencedAnswers">;

export function relayBinding(config: Config, projectId: string, permissions: RelayPermissions, previous: readonly string[] = []) {
  try {
    const policy = config.projects.find(item => item.id === projectId)?.team?.permissions;
    if (!policy && !permissions.relayAuthorityRequired(projectId, previous)) return { ready: true };
    if (policy) {
      checkCredentials(policy);
      assertGuestPaths(policy.scope);
    }
    const digest = permissions.relayAuthority(projectId, previous);
    if (digest && /^[a-f0-9]{64}$/.test(digest)) return { ready: true, digest };
  } catch { return { ready: false }; }
  return { ready: false };
}

export function permissionHistory(config: Config, projectId: string, permissions: RelayPermissions, history: readonly Prior[]) {
  const policy = config.projects.find(item => item.id === projectId)?.team?.permissions;
  const binding = relayBinding(config, projectId, permissions, history.map(item => item.run.id));
  return binding.ready && history.every(({ run, relayAuthorityDigest, unfencedAnswers }) =>
    run.projectId === projectId && isDeepStrictEqual(run.permissions, policy) && relayAuthorityDigest === binding.digest &&
    !unfencedAnswers?.length && !run.permissionsRevokedAt && !run.permissionRecovery && !run.permissionDecisions?.length &&
    !run.permissionAgentDecisions?.length && !run.members.some(member => member.role === "permission-coordinator" || member.permissionBlocked));
}

export function publicationPermissions(config: Config, permissions: RelayPermissions, stored: Prior) {
  const { run, relayAuthorityDigest } = stored;
  if (!relayAuthorityDigest) return permissionHistory(config, run.projectId, permissions, [stored]);
  if (stored.unfencedAnswers?.length || run.permissionRecovery || run.permissionsRevokedAt || run.permissionDecisions?.length ||
      run.members.some(member => member.role === "permission-coordinator" || member.permissionBlocked) ||
      run.permissionAgentDecisions?.some(result => result.result !== "allowed" || result.delivery !== "receipt" ||
        !run.members.some(member => member.memberId === result.memberId && member.sessionId === result.sessionId &&
          member.role === result.role && member.taskId === result.taskId && member.revision === run.revision))) return false;
  return permissions.relayPublicationClear?.(run.projectId, run.id) === true;
}

export function relayPermissionProfile(provider: SpritePlan["provider"], profile: AgentProfile) {
  if (provider === "claude" && headlessLaunch(provider, profile, true).unservable) return false;
  const { args } = profile;
  return args.every((arg, i) => {
    const [flag, value] = arg.split("=", 2);
    if (flag === "--permission-mode") return provider === "claude" && (value ?? args[i + 1]) === "default";
    return !["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--yolo", "--allowedTools",
      "--allowed-tools", "--mode"].includes(flag);
  });
}

const authority = z.object({ authority: z.object({ permissions: z.unknown().optional() }) });

export function relayPermissionPlan({ run, relayAuthorityDigest }: Pick<Stored, "run" | "relayAuthorityDigest">,
  role: TeamMember["role"], plan: SpritePlan) {
  if (!relayAuthorityDigest) return relayAuthorityDigest === undefined && !run.permissions;
  if (role !== "intent-checker") {
    const guest = authority.safeParse(plan.guestContext);
    if (!guest.success || !isDeepStrictEqual(guest.data.authority.permissions, run.permissions)) return false;
  }
  if (role === "scout" || plan.provider !== "claude") return true;
  const shape = headlessLaunch(plan.provider, plan.profile, true);
  return !shape.headless || !shape.unservable && plan.headless?.record.channel === true;
}
