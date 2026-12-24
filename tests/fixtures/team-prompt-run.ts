import assert from "node:assert/strict";
import { readRequestSchema } from "../../packages/host/src/read-request.js";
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

export const READ_POOL_INSTRUCTION_LEAD = "When a repository read would change your decision, send a phased request through the report tool. Example: ";
const READ_POOL_EXAMPLE_TAIL = ". Read readGrant in ";

export const CREDENTIAL_GUIDANCE = "The host scans member inputs for credentials, so describe credential-shaped test data in words and build it at run time.";

export function beforeCredentialGuidance(prompt: string, role: TeamMember["role"]): string {
  const paragraphs = prompt.split("\n\n");
  const index = paragraphs.indexOf(CREDENTIAL_GUIDANCE);
  assert.equal(prompt.split(CREDENTIAL_GUIDANCE).length - 1, role === "project-manager" ? 1 : 0, role);
  if (role !== "project-manager") return prompt;
  assert.ok(index > 0 && paragraphs[index - 1]!.startsWith("Resolve product and shared-interface decisions before dispatch."));
  paragraphs.splice(index, 1);
  return paragraphs.join("\n\n");
}

export function withoutReadPoolInstructions(prompt: string): string {
  const paragraphs = prompt.split("\n\n");
  const matches = paragraphs.filter(paragraph => paragraph.startsWith(READ_POOL_INSTRUCTION_LEAD));
  assert.equal(matches.length, 1, "expected exactly one phased read-pool instruction paragraph");
  const paragraph = matches[0]!;
  const tailIndex = paragraph.indexOf(READ_POOL_EXAMPLE_TAIL, READ_POOL_INSTRUCTION_LEAD.length);
  assert.ok(tailIndex > READ_POOL_INSTRUCTION_LEAD.length, "expected read-pool JSON example before readGrant sentence");
  readRequestSchema.parse(JSON.parse(paragraph.slice(READ_POOL_INSTRUCTION_LEAD.length, tailIndex)));
  return paragraphs.filter(item => item !== paragraph).join("\n\n");
}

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
