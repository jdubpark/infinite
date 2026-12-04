import assert from "node:assert/strict";
import { steeringInstructions } from "../../packages/host/src/team-prompts.js";
import type { TeamMember, TeamModelProfile, TeamRun } from "../../packages/host/src/team-types.js";
import type { Provider } from "../../packages/host/src/types.js";

export const ENTRY_PROVIDERS = ["claude", "codex", "opencode"] as const;
export const ENTRY_PROFILE: TeamModelProfile = {
  id: "fixture-profile",
  label: "Fixture profile",
  provider: "claude",
  model: "fixture-model",
  effort: "high",
};

export function beforeFamilySteering(prompt: string, role: TeamMember["role"], provider: Provider, profile?: TeamModelProfile): string {
  if (role === "permission-coordinator") return prompt;
  const expected = steeringInstructions(provider, profile?.model);
  if (!expected) return prompt;
  const paragraphs = prompt.split("\n\n");
  const index = profile ? 2 : 1;
  assert.equal(paragraphs[index], expected, `${role} ${provider} steering slot`);
  paragraphs.splice(index, 1);
  return paragraphs.join("\n\n");
}

export function smallRun(extra: Partial<TeamRun> = {}): TeamRun {
  return {
    id: "00000000-0000-4000-8000-000000000011",
    projectId: "example-project",
    provider: "claude",
    title: "Entry prompt run",
    objective: "Preserve the owner-visible contract.",
    parallelism: 1,
    revision: 1,
    status: "implementing",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    workspace: "/home/dev/projects/example",
    branch: "infinite/team-entry",
    baseCommit: "a".repeat(40),
    tasks: [],
    members: [],
    decisions: [],
    checks: [],
    steering: [],
    events: [],
    round: 1,
    ...extra,
  } as TeamRun;
}
