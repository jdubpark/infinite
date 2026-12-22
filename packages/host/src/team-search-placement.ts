import { teamModelLaunch } from "./launch.js";
import type { Manager } from "./manager.js";
import { isOpen } from "./search-engine.js";
import { admissionSessions, sessionSlotCount } from "./sprites/member-liveness.js";
import { spritePlacement, spriteProfile } from "./sprites/member-spec.js";
import { SPRITE_MEMBER_PROVIDERS } from "./sprites/member-types.js";
import type { LauncherHost } from "./team-launcher.js";
import { searchBackend, searchBackendMatches } from "./team-search-backend.js";
import type { TeamMember, TeamModelProfile, TeamRun } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Stored } from "./teams.js";
import type { Provider } from "./types.js";

function placement(host: LauncherHost, run: TeamRun, provider: Provider) {
  const sprites = host.options?.sprites;
  const backend = searchBackend(host.config, sprites, run);
  if (backend !== "sprite") return backend;
  if (!sprites) return "unavailable";
  if (sprites.config.members?.roles?.includes("implementer") === false ||
      !SPRITE_MEMBER_PROVIDERS.some(candidate => candidate === provider)) return "host";
  if (!sprites.images?.image || !sprites.plans?.save || !sprites.operations?.store?.get || !sprites.operations.launch ||
      !host.manager.withSpriteSlot || !host.manager.projectContexts?.snapshot ||
      provider === "antigravity" && !sprites.config.golden?.agy) return "unavailable";
  if (!spritePlacement(sprites.config, true, run, { role: "implementer", provider })) return "unavailable";
  return provider === "antigravity" && !sprites.agy?.ready() ? "waiting" : "sprite";
}

export function primaryPlacementReady(host: LauncherHost, run: TeamRun, member: TeamMember) {
  const target = placement(host, run, member.provider ?? run.provider);
  return target !== "unavailable" && target !== "waiting";
}

export function eligibleChallenger(host: LauncherHost, run: TeamRun, profile: TeamModelProfile) {
  const agent = host.config.agents[profile.provider];
  if (!agent) return false;
  try {
    const target = placement(host, run, profile.provider);
    if (target === "unavailable" || target === "waiting") return false;
    if (target === "sprite") spriteProfile(host.config, profile.provider, profile);
    else teamModelLaunch(agent, profile);
    return true;
  } catch { return false; }
}

export function challengerSlots(host: LauncherHost, run: TeamRun, rows: Awaited<ReturnType<Manager["list"]>>) {
  const sprites = host.options?.sprites;
  const backend = searchBackend(host.config, sprites, run);
  if (backend === "unavailable") return 0;
  const used = backend === "sprite" ? sessionSlotCount(rows, [], new Map(), sprites) : admissionSessions(rows, sprites, false).length;
  return Math.max(0, host.config.maxSessions - used);
}

export function searchPlacement(host: LauncherHost, run: TeamRun, member: TeamMember) {
  if (member.role !== "implementer" || !run.searches?.length) return;
  const search = host.searchRuntime.findOpenMemberSearch(run, member.memberId, "live");
  if (!search) return;
  if (!searchBackendMatches(host.config, host.options?.sprites, run, search))
    throw new TeamError(409, "sprite-launch-failed", "The search member's Sprite configuration changed before launch.");
  const target = placement(host, run, member.provider ?? run.provider);
  if (target === "local" && !member.sprite) return;
  if (target === "unavailable" || member.sprite && target !== "sprite" && target !== "waiting" || member.baseCommit !== search.baseCommit)
    throw new TeamError(409, "sprite-launch-failed", "The search member's Sprite configuration or base commit is unavailable.");
  return target;
}

export function withdrawSearchLaunch(host: LauncherHost, stored: Stored, member: TeamMember) {
  if (member.role !== "implementer" || member.status !== "queued" || member.sprite || !stored.run.searches?.length) return false;
  const search = host.searchRuntime.findOpenMemberSearch(stored.run, member.memberId, "live");
  if (!search?.spriteBackend) return false;
  host.searchRuntime.dispatchEvent(stored, search.id, search.contestants[0]?.memberId === member.memberId
    ? { kind: "halt", reason: "block" }
    : { kind: "left", memberId: member.memberId, reason: "blocked" });
  return true;
}

export function cancelledSearchLaunch(run: TeamRun, member: TeamMember) {
  if (member.role !== "implementer") return false;
  const search = run.searches?.find(item => item.mode === "live" && item.contestants.some(c => c.memberId === member.memberId));
  if (!search) return false;
  const index = search.contestants.findIndex(c => c.memberId === member.memberId);
  return Boolean(search.contestants[index]?.left || !isOpen(search) &&
    (index > 0 || search.state === "resolved" && search.winner !== member.memberId));
}
