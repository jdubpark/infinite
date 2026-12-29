import type { ProjectGroup, ProjectGroupList } from "./project-group-types.js";

export function groupHoldsCheckout(group: ProjectGroup, projectId: string): boolean {
  return group.repos.some(repo => repo.projectId === projectId || repo.checkouts.some(checkout => checkout.projectId === projectId));
}

export type MissionProjectTarget = { group: ProjectGroup; checkout?: string };

export function resolveMissionProject(
  groups: ProjectGroupList,
  explicitId: string | undefined,
  currentDirectory: string,
  binding: (directory: string) => string | undefined,
): MissionProjectTarget {
  if (explicitId !== undefined) {
    if (!explicitId.trim()) throw new Error("The project ID is empty. Give an ID, or leave it out to use the project of this directory.");
    const group = groups.groups.find(item => item.id === explicitId);
    if (group) return { group };
    const holder = groups.groups.find(item => groupHoldsCheckout(item, explicitId));
    if (!holder) throw new Error(`Unknown project ID: ${explicitId}`);
    return { group: holder, checkout: explicitId };
  }
  const projectId = binding(currentDirectory);
  if (!projectId) throw new Error("No repository project is bound to this directory. Run infinite repo init or use --project ID.");
  const holder = groups.groups.find(item => item.id === projectId || groupHoldsCheckout(item, projectId));
  if (!holder) throw new Error("The current repository is not in an available project. Run infinite projects and select a project with --project ID.");
  return groupHoldsCheckout(holder, projectId) ? { group: holder, checkout: projectId } : { group: holder };
}
