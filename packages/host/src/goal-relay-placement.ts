import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { relayBinding, relayPermissionPlan, relayPermissionProfile, type RelayPermissions, type RelayPermissionHost } from "./goal-relay-authority.js";
import { autonomyOf, type AutonomyMode } from "./autonomy.js";
import { evaluatorProfiles, intentCheckPin, startMode, verdictPin } from "./evaluator-profiles.js";
import { canonicalJson } from "./evidence/crypto.js";
import { familyOf } from "./permission-families.js";
import type { ProjectContexts } from "./project-context.js";
import { spriteChecksEnabled } from "./sprites/check-run.js";
import { assertGuestPaths, checkCredentials } from "./sprites/guest-input.js";
import { spritePlacementBlockers, spriteProfile, type SpritePlacementBlocker, type SpritePlan } from "./sprites/member-spec.js";
import type { SpritesService } from "./sprites/service.js";
import type { TeamKernel } from "./team-kernel.js";
import { spriteImageSetup } from "./team-sprite-checks.js";
import { fixedRuleFailure, lineupProfiles, teamLineupSchema, type TeamCommand, type TeamLineup, type TeamMember, type TeamModelProfile } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Stored, TeamServiceOptions } from "./teams.js";
import type { Config } from "./types.js";

export type RelaySprites = Pick<SpritesService, "config"> & Partial<Record<"agy" | "codex" | "relayPublisher", { ready(): boolean }>>;
type Placement = { config: Config; projectId: string; sprites?: RelaySprites; relayPermissions: RelayPermissions; lineup: TeamLineup; autonomy?: AutonomyMode };
type Role = TeamMember["role"];
export type RelayRoleBlocker = SpritePlacementBlocker | "golden-unavailable" | "profile-ineligible" | "no-independent-checker" |
  "merge-required" | "source-mismatch" | "publication-disabled" | "publisher-unavailable";
export type RelayRoleBlockers = Partial<Record<"reviewer" | "intent-checker" | "delivery", RelayRoleBlocker[]>>;

export function separableProjectContext(snapshot: ReturnType<ProjectContexts["snapshot"]>, projectId: string, path: string) {
  return snapshot.text === "" && snapshot.sources.length === 1 && snapshot.sources[0].projectId === projectId &&
    snapshot.root === realpathSync(path);
}

export function relayContextReady({ config, projectId, projectContexts }: Pick<Placement, "config" | "projectId"> & {
  projectContexts: Pick<ProjectContexts, "snapshot">;
}) {
  try {
    const project = config.projects.find(item => item.id === projectId);
    return Boolean(project && !project.linear && separableProjectContext(projectContexts.snapshot(projectId), projectId, project.path));
  } catch { return false; }
}

function isolatedSetup(command: TeamCommand | undefined, image = false) {
  if (!command) return true;
  const install = ([program, operation, ...flags]: string[]) => program === "npm" && operation === "ci" &&
    flags.includes("--ignore-scripts") && flags.every(flag => ["--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"].includes(flag));
  if (command.command === "npm") return install([command.command, ...command.args]);
  const [flag, script] = command.args;
  if (!image || command.command !== "sh" || command.args.length !== 2 || !["-c", "-ec"].includes(flag) ||
      !/^[a-z0-9_./= &-]+$/.test(script)) return false;
  const steps = script.split("&&").map(step => step.trim().split(/ +/));
  return steps.length === 2 && install(steps[0]) &&
    isDeepStrictEqual(steps[1], ["npm", "rebuild", "node-pty", "--nodedir=/usr/local"]);
}

function guestChecks(commands: TeamCommand[]) {
  try {
    checkCredentials(commands);
    for (const command of commands) for (const field of [command.command, ...command.args]) assertGuestPaths(field);
    return commands.length > 0;
  } catch { return false; }
}

function fallbackPool(lineup: TeamLineup) {
  const profiles = lineupProfiles(lineup);
  return (selected: TeamModelProfile[]) => {
    const pool = new Set(selected);
    for (const profile of pool) {
      const next = profile.limitFallback && profiles.find(candidate => candidate.id === profile.limitFallback);
      if (next) pool.add(next);
    }
    return [...pool];
  };
}

function placementDigest(value: unknown) {
  return createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(value)))).digest("hex");
}

export function relayPlacement(input: Placement) {
  return placementFor(input, "admission");
}

function placementFor({ config, sprites, relayPermissions, projectId, lineup, autonomy }: Placement, stage: "admission" | "pinned") {
  const agyAvailable = stage === "admission" ? sprites?.agy?.ready() === true : Boolean(sprites?.agy);
  const codexAvailable = stage === "admission" ? sprites?.codex?.ready() === true : Boolean(sprites?.codex);
  const project = config.projects.find(item => item.id === projectId);
  const team = project?.team, guest = sprites?.config;
  const override = guest?.members?.setup?.[projectId];
  const reasons: string[] = [];
  const isolatedCheckout = spriteChecksEnabled(guest, { projectId });
  if (!isolatedCheckout || !team || team.establishChecks || !guestChecks(team.checks)) reasons.push("checks-isolation");
  if (!isolatedSetup(team?.setup) || !isolatedSetup(override, true) ||
      !isDeepStrictEqual(override, config.sprites?.members?.setup?.[projectId])) reasons.push("setup-isolation");
  const { ready, digest: authorityDigest } = relayBinding(config, projectId, relayPermissions);
  if (!ready) reasons.push("permission-isolation");
  const flags = { mission: false, handoff: false };
  if (verdictPin({ ...team?.objective, ...flags })) reasons.push("evaluator-isolation");
  const mode = autonomy ?? startMode(project, lineup).mode;
  const intent = intentCheckPin({ ...flags, setting: team?.objective?.intentCheck, autonomy: mode });
  const pool = fallbackPool(lineup);
  const placementBlockers = (role: Role, profile: TeamModelProfile): RelayRoleBlocker[] => {
    const { provider } = profile;
    try {
      const blockers: RelayRoleBlocker[] = spritePlacementBlockers(guest, agyAvailable, { projectId, provider, relayApplied: true }, { role, provider });
      if (provider === "codex" && guest?.codexReviewer && !blockers.includes("provider-unsupported") && !codexAvailable)
        blockers.push("connector-unready");
      if (guest && (!guest.golden || provider === "antigravity" && !guest.golden.agy)) blockers.push("golden-unavailable");
      if (!familyOf(profile)) blockers.push("profile-ineligible");
      else if (!blockers.includes("provider-unsupported") && guest?.golden && (provider !== "codex" || guest.codexReviewer)) {
        try {
          const launch = spriteProfile(config, provider, profile);
          if (authorityDigest && !relayPermissionProfile(launch.provider, launch.profile)) blockers.push("profile-ineligible");
        }
        catch { blockers.push("profile-ineligible"); }
      }
      return blockers;
    } catch { return ["profile-ineligible"]; }
  };
  const placed = (role: Role, profile: TeamModelProfile) => !placementBlockers(role, profile).length;
  const roleBlockers: RelayRoleBlockers = {};
  const blockedProfiles = (role: keyof RelayRoleBlockers, profiles: TeamModelProfile[]) =>
    [...new Set(profiles.flatMap(profile => placementBlockers(role, profile)))];
  const managers = pool([lineup.coordinator, ...lineup.coordinators ?? []]);
  const reviewers = pool([lineup.reviewer, ...lineup.reviewers ?? []]);
  const reviewerFamilies = new Set(reviewers.map(familyOf));
  const independent = (profile: TeamModelProfile) => !reviewerFamilies.has(familyOf(profile));
  const integrators = pool([lineup.integrator]);
  const escalations = pool(lineup.escalations ?? []);
  const available = lineup.implementers.filter(profile => pool([profile]).every(candidate =>
    placed("implementer", candidate) && placed("scout", candidate)));
  const implementers = available.filter(profile => pool([profile]).every(independent));
  const selected = { ...lineup, implementers };
  const authors = [...integrators, ...escalations];
  if (!managers.every(profile => placed("project-manager", profile))) reasons.push("coordinator-isolation");
  if (!integrators.every(profile => placed("integrator", profile))) reasons.push("integrator-isolation");
  const deliveryProfiles = team?.delivery ? pool([lineup.coordinator]) : [];
  if (team?.delivery) {
    const blocked = new Set(blockedProfiles("delivery", deliveryProfiles));
    if (deliveryProfiles.some(profile => profile.tier !== "strong")) blocked.add("profile-ineligible");
    if (team.delivery.mode !== "merge") blocked.add("merge-required");
    const source = project?.source;
    if (source?.mode !== "github" || source.repository !== team.delivery.repository || source.baseBranch !== team.delivery.baseBranch ||
        config.source?.remoteOverrides?.[projectId] !== undefined) blocked.add("source-mismatch");
    if (config.teams?.publishHeads === false) blocked.add("publication-disabled");
    if (!config.autonomy?.boundary?.github || !sprites?.relayPublisher?.ready()) blocked.add("publisher-unavailable");
    if (blocked.size) {
      reasons.push("delivery-isolation");
      roleBlockers.delivery = [...blocked];
    }
  }
  const reviewerBlockers = blockedProfiles("reviewer", reviewers);
  if (reviewerBlockers.length) {
    reasons.push("reviewer-isolation");
    roleBlockers.reviewer = reviewerBlockers;
  }
  if (!available.length || !escalations.every(profile => placed("implementer", profile)) ||
      implementers.length && (!teamLineupSchema.safeParse(selected).success ||
        !implementers.some(profile => !fixedRuleFailure(lineup, { allowContributor: team?.routing?.allowContributor === true }, profile))))
    reasons.push("worker-isolation");
  const conflict = !implementers.length && available.length > 0 || !authors.every(independent) ||
    Boolean(lineup.reviewer.tracks) || reviewers.some(profile => profile.tier !== "strong" || !familyOf(profile));
  if (conflict) reasons.push("author-conflict");
  const evaluators = evaluatorProfiles(lineup).filter(profile => familyOf(profile) !== familyOf(lineup.coordinator));
  const checkers = intent === "on" ? fallbackPool(selected)(evaluators)
    .filter(candidate => evaluators.some(profile => profile.id === candidate.id)) : [];
  if (intent === "on") {
    const checkerBlockers = blockedProfiles("intent-checker", checkers);
    if (!managers.every(author => checkers.some(profile => familyOf(profile) !== familyOf(author)))) checkerBlockers.push("no-independent-checker");
    if (checkerBlockers.length) {
      reasons.push("intent-check-isolation");
      roleBlockers["intent-checker"] = checkerBlockers;
    }
  }
  const roles = new Map<Role, TeamModelProfile[]>([
    ["project-manager", managers], ["scout", pool(implementers)], ["implementer", pool([...implementers, ...escalations])],
    ["integrator", integrators], ["reviewer", reviewers], ["intent-checker", checkers], ["delivery", deliveryProfiles],
  ]);
  const isolationDigest = reasons.length ? undefined : placementDigest({
    projectId, root: realpathSync(project!.path), source: project?.source, linear: project?.linear, mode, intent, lineup: selected,
    checks: team?.checks, projectSetup: team?.setup, establishChecks: team?.establishChecks, objective: team?.objective,
    permissions: team?.permissions, authorityDigest, delivery: team?.delivery, allowContributor: team?.routing?.allowContributor === true,
    elevated: team?.features?.elevated, elevatedTokens: team?.features?.elevatedTokens,
    warmRepair: team?.warmRepair ?? config.teams?.warmRepair ?? false, commandPrefix: config.teams?.commandPrefix,
    publication: team?.delivery && { github: config.autonomy?.boundary?.github, publishHeads: config.teams?.publishHeads },
    codexReviewer: guest?.codexReviewer, golden: guest?.golden, agyTokenCommand: guest?.agyTokenCommand,
    setup: override, inputs: guest?.members?.setupInputs, connectors: guest?.connectors,
    agents: [...new Set([...roles.values()].flat().map(profile => profile.provider))].map(provider => config.agents[provider]),
  });
  return { lineup: selected, roles, isolatedCheckout, reasons, isolationDigest, authorityDigest, reviewerFamilies, conflict, intent,
    ...(Object.keys(roleBlockers).length ? { roleBlockers } : {}) };
}

export function relayReadiness(input: Omit<Placement, "lineup"> & {
  projectContexts: Pick<ProjectContexts, "snapshot">;
  entries?: Pick<NonNullable<TeamServiceOptions["entries"]>, "available">;
}) {
  const lineup = input.config.teams?.lineup;
  let reasons: string[];
  let roleBlockers: RelayRoleBlockers | undefined;
  try {
    const placement = lineup && relayPlacement({ ...input, lineup });
    reasons = placement?.reasons ?? ["no-lineup"];
    if (input.config.teams?.blackboard?.tools === true && input.entries?.available()) reasons.push("blackboard-history");
    roleBlockers = placement?.roleBlockers;
  } catch { reasons = ["isolation-unavailable"]; }
  if (!relayContextReady(input)) reasons.push("project-context");
  return { ready: !reasons.length, reasons, ...(roleBlockers ? { roleBlockers } : {}) };
}

export function assertRelayPlacement({ run, relayIsolationDigest, relayAuthorityDigest }: Pick<Stored, "run" | "relayIsolationDigest" | "relayAuthorityDigest">,
  config: Config, sprites: RelaySprites | undefined, relayPermissions: RelayPermissions) {
  if (!run.relayApplied) return;
  const placement = run.lineup && placementFor({
    config, sprites, relayPermissions, projectId: run.projectId, lineup: run.lineup, autonomy: autonomyOf(run),
  }, "pinned");
  if (!placement?.isolationDigest || relayIsolationDigest !== placement.isolationDigest ||
      !isDeepStrictEqual(run.lineup, placement.lineup) || run.intentCheck !== placement.intent ||
      relayAuthorityDigest !== placement.authorityDigest || run.permissionsRevokedAt ||
      !isDeepStrictEqual(run.permissions, config.projects.find(p => p.id === run.projectId)?.team?.permissions) ||
      !isDeepStrictEqual(run.delivery, config.projects.find(p => p.id === run.projectId)?.team?.delivery) ||
      run.establishChecks || run.verification || run.verdicts)
    throw new TeamError(409, "relay-isolation-required", "The isolated lineup, setup or required checks changed after the handoff.");
  return placement;
}

export function assertRelayPlan(stored: Stored, role: Role, config: Config, plan?: SpritePlan) {
  const { run } = stored;
  if (!run.relayApplied) return;
  if (!plan || !relayPermissionPlan(stored, role, plan) || !relayImageSetupMatches(config, run.projectId, role, plan.setup))
    throw new TeamError(409, "relay-isolation-required", "The assignment cannot run in an isolated Sprite.");
}

function relayImageSetupMatches(config: Config, projectId: string, role: Role, actual: TeamCommand | undefined) {
  const setup = config.projects.find(project => project.id === projectId)?.team?.setup;
  const expected = role === "intent-checker" ? undefined : config.sprites?.members?.setup?.[projectId] ?? setup;
  return isolatedSetup(actual, true) && isDeepStrictEqual(expected, actual);
}

export async function relayWorkspaceSetup(host: Pick<TeamKernel, "assertRunPath" | "config"> & RelayPermissionHost & { options?: TeamServiceOptions },
  stored: Stored, cwd: string, commit: string, setup: TeamCommand, signal: AbortSignal) {
  const { run } = stored, sprites = host.options?.sprites;
  const placement = assertRelayPlacement(stored, host.config, sprites, host.relayPermissions);
  const team = host.config.projects.find(project => project.id === run.projectId)?.team;
  if (!sprites || !placement || !isDeepStrictEqual(setup, team?.setup))
    throw new TeamError(409, "relay-isolation-required", "The project setup requires an isolated Sprite.");
  host.assertRunPath(stored, cwd);
  const checkId = randomUUID();
  const session = await sprites.checks.open({
    checkId, runId: run.id, projectId: run.projectId, cwd, commit, commands: [setup],
    imageSetup: spriteImageSetup(sprites, run, team), prefix: host.config.teams?.commandPrefix,
    assertPath: path => host.assertRunPath(stored, path), signal,
  });
  const result = await session.run({ command: setup, phase: "setup", context: "setup" }, 600_000)
    .finally(() => session.close());
  const receipt = session.receipt, [row] = receipt.commands;
  if (result.status !== "passed" || result.exitCode !== 0 || result.changed || receipt.outcome !== "passed" ||
      receipt.id !== checkId || receipt.sourceCommit !== commit || receipt.commands.length !== 1 ||
      row.phase !== "setup" || row.status !== "passed" || row.exitCode !== 0 || !isDeepStrictEqual(row.command, setup))
    throw new TeamError(409, "team-setup-failed", "The configured setup did not pass in the isolated checkout.");
  signal.throwIfAborted();
  assertRelayPlacement(stored, host.config, sprites, host.relayPermissions);
}
