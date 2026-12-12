import type { ClientApi } from "./client-api.js";
import type { ProjectSourceStatus } from "./project-source.js";
import { boundTeamProject } from "./team-cli.js";
import type { TuiProjectChoice, TuiState } from "./tui-types.js";

export { boundTeamProject };

type ProjectDetailSummary = {
  id: string;
  name: string;
  source?: ProjectSourceStatus;
  sync?: { appliedAt?: string; lastSyncedAt?: string; pendingGeneration?: { reason: string } };
};

const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();

export async function describeSourceFromProject(
  api: ClientApi,
  projectId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const detail = await api.json<ProjectDetailSummary>(`/projects/${encodeURIComponent(projectId)}`, undefined, signal);
    if (detail.source?.mode === "github") {
      const repo = clean(detail.source.repository ?? "github");
      const branch = clean(detail.source.baseBranch ?? "main");
      const head = detail.source.appliedHead ? ` @ ${clean(detail.source.appliedHead).slice(0, 8)}` : "";
      return `github ${repo}@${branch}${head}`;
    }
    if (detail.sync?.pendingGeneration) {
      return `laptop sync · pending (${clean(detail.sync.pendingGeneration.reason)})`;
    }
    if (detail.sync?.appliedAt) {
      return "laptop sync · applied";
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function pickDisambiguatedChoice(matches: readonly TuiProjectChoice[], wanted: string): TuiProjectChoice {
  if (matches.length === 1) return matches[0]!;
  const bound = matches.filter(item => item.boundToCwd);
  if (bound.length === 1) return bound[0]!;
  const exactGroupRoot = matches.filter(item => item.checkoutId === undefined);
  if (exactGroupRoot.length === 1) return exactGroupRoot[0]!;
  const primary = matches.filter(item => item.primary);
  if (primary.length === 1) return primary[0]!;
  throw new Error(`Project "${clean(wanted)}" is ambiguous; use an explicit project or checkout ID.`);
}

export function resolveDefaultProjectKey(
  projects: readonly TuiProjectChoice[],
  explicitProjectFlag?: string,
  configuredProjectId?: string,
): string {
  if (explicitProjectFlag) {
    const wanted = explicitProjectFlag.trim();
    const byKey = projects.filter(choice => choice.key === wanted);
    if (byKey.length > 0) return pickDisambiguatedChoice(byKey, wanted).key;
    const byCheckout = projects.filter(choice => choice.checkoutId === wanted);
    if (byCheckout.length > 0) return pickDisambiguatedChoice(byCheckout, wanted).key;
    const byRepo = projects.filter(choice => choice.repoProjectId === wanted);
    if (byRepo.length > 0) return pickDisambiguatedChoice(byRepo, wanted).key;
    const byGroup = projects.filter(choice => choice.groupId === wanted);
    if (byGroup.length > 0) return pickDisambiguatedChoice(byGroup, wanted).key;
    const lowered = wanted.toLowerCase();
    const byName = projects.filter(
      choice =>
        (choice.checkoutName && choice.checkoutName.toLowerCase() === lowered) ||
        choice.repoName.toLowerCase() === lowered ||
        choice.groupName.toLowerCase() === lowered,
    );
    if (byName.length > 0) {
      if (byName.length === 1) return byName[0]!.key;
      const distinctGroups = new Set(byName.map(item => item.groupId));
      if (distinctGroups.size === 1) {
        const groupRoot = byName.filter(item => item.checkoutId === undefined && item.groupName.toLowerCase() === lowered);
        if (groupRoot.length === 1) return groupRoot[0]!.key;
      }
      throw new Error(`Project name "${clean(wanted)}" is ambiguous; use an explicit project or checkout ID.`);
    }
    throw new Error(`Unknown project: ${clean(wanted)}`);
  }
  const bound = projects.find(choice => choice.boundToCwd);
  if (bound) return bound.key;
  if (configuredProjectId) {
    for (const tier of [
      (choice: TuiProjectChoice) => choice.key === configuredProjectId,
      (choice: TuiProjectChoice) => choice.checkoutId === configuredProjectId,
      (choice: TuiProjectChoice) => choice.repoProjectId === configuredProjectId,
      (choice: TuiProjectChoice) => choice.groupId === configuredProjectId,
    ]) {
      const found = projects.find(tier);
      if (found) return found.key;
    }
  }
  return projects.find(choice => choice.primary)?.key ?? projects[0]?.key ?? "";
}

export function selectedProjectOf(state: Pick<TuiState, "selectedProjectKey" | "snapshot">): TuiProjectChoice | undefined {
  if (!state.selectedProjectKey) return undefined;
  return state.snapshot.projects.find(choice => choice.key === state.selectedProjectKey);
}

export function sameProjectTarget(
  left: TuiProjectChoice | undefined,
  right: TuiProjectChoice | undefined,
): boolean {
  return Boolean(
    left &&
      right &&
      left.key === right.key &&
      left.groupId === right.groupId &&
      left.repoProjectId === right.repoProjectId &&
      left.checkoutId === right.checkoutId,
  );
}
