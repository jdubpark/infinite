import assert from "node:assert/strict";
import test from "node:test";
import { initialAttention, type Attention, type Prompt } from "@infinite/attention";
import { allAgents, buildSwarm } from "@infinite/attention/swarm";
import { promptOwner } from "../packages/host/src/notifier.js";
import { publicAttention } from "../packages/host/src/session-listing.js";
import { teamListItem } from "../packages/host/src/team-list.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import { emptyRollup } from "../packages/host/src/team-usage.js";
import { TeamViews, type ViewsHost } from "../packages/host/src/team-views.js";
import type { Stored } from "../packages/host/src/teams.js";
import { hostEntryRun } from "./fixtures/host-entry-run.js";
import { rand, type Rand } from "./outcome-sim-script.js";
import { limitLineup } from "./team-fixture.js";

const seed = Number(process.env.SWARM_PROMPT_OWNER_SEED ?? 760760);
assert.ok(Number.isSafeInteger(seed));
const RUNS = 3000;
const at = "2026-11-13T12:00:00.000Z";
const SESSION = "00000000-0000-4000-8000-00000000d001", OTHER = "00000000-0000-4000-8000-00000000d002";
const HASHES = ["a".repeat(64), "b".repeat(64)];
const STATUSES: TeamRun["status"][] = ["planning", "implementing", "verifying", "needs-input", "paused", "blocked"];

function generatePrompt(r: Rand): Prompt {
  const screen = r.chance(0.4);
  return {
    id: r.int(1, 2), kind: r.chance(0.85) ? "permission" : "question", title: r.chance(0.05) ? "Code mode (experimental)" : "Run this command?",
    options: [{ index: 0, label: "Yes, proceed", role: "accept" }, { index: 1, label: "No", role: "reject" }], acceptsText: false, hash: r.pick(HASHES),
    ...(screen ? { source: "screen", pinned: r.chance(0.8), detail: "$ npm run check" }
      : { source: "hook", tool: { name: "Bash", input: { command: "npm run check" }, inputComplete: r.chance(0.85) } }),
    ...(r.chance(0.08) ? { destructive: { pattern: "rm-rf" } } : {}), ...(r.chance(0.08) ? { multiSelect: true } : {}), ...(r.chance(0.08) ? { ownerOnly: true } : {}),
  } as Prompt;
}

function generateRun(r: Rand): Stored {
  const base = hostEntryRun(), permissions = r.chance(0.85) ? { mode: "coordinator" as const, scope: "Approve checks.", maxDecisions: r.int(1, 3) } : undefined;
  const lineup = structuredClone(limitLineup);
  if (r.chance(0.2)) lineup.coordinator.tier = "light";
  if (r.chance(0.2)) lineup.permissionReviewer = { ...lineup.coordinator, id: "permission-reviewer", tier: "light" };
  const decision = () => ({
    targetSessionId: r.chance(0.7) ? SESSION : OTHER, promptId: r.int(1, 2), promptHash: r.pick(HASHES), revision: base.revision,
    status: r.pick(["pending", "reviewing", "approved", "answering", "escalated", "uncertain", "answered", "stale"]),
  });
  const recovery = () => ({
    id: "recovery-1", targetSessionId: SESSION, promptId: r.int(1, 2), promptHash: r.pick(HASHES), revision: base.revision,
    status: r.pick(["expanding", "diagnosing", "reviewing-evidence", "complete", "exhausted", "interrupted"]),
  });
  const run = {
    ...base, status: r.pick(STATUSES), permissions, ...(r.chance(0.9) ? { lineup } : {}), ...(r.chance(0.1) ? { permissionsRevokedAt: at } : {}),
    ...(r.chance(0.05) ? { relayApplied: true } : {}),
    permissionDecisions: Array.from({ length: r.chance(0.5) ? 0 : r.int(1, 3) }, decision), permissionRecovery: { requests: r.chance(0.8) ? [] : [recovery()] },
    members: [{
      ...base.members[1]!, sessionId: SESSION, status: r.pick(["running", "waiting"]), revision: r.chance(0.9) ? base.revision : base.revision - 1,
      role: r.chance(0.9) ? "implementer" : "permission-coordinator",
    }],
  } as unknown as TeamRun;
  return { run, ...(r.chance(0.08) ? { halt: { token: "halt-1" } } : {}) } as unknown as Stored;
}

test(`seed ${seed}: a member's prompt is in review only while the host's own rule keeps it from the owner`, () => {
  const r = rand(seed), seen = new Map<string, number>();
  for (let index = 0; index < RUNS; index += 1) {
    const stored = generateRun(r), agentEligible = r.chance(0.1), holder = r.chance(0.9) ? "owner" as const : r.pick(["agent", "undecided"] as const);
    const views = new TeamViews({ records: new Map([[stored.run.id, stored]]), agentEligible: () => agentEligible } as unknown as ViewsHost);
    const attention: Attention = { ...initialAttention(at, true), state: "needs-you", prompt: generatePrompt(r) };
    const owner = promptOwner({ id: SESSION, attention }, { holder: () => holder }, views);
    const model = buildSwarm({
      sessions: [{ id: SESSION, title: "Member", provider: "claude", projectId: stored.run.projectId, status: "running", attention: publicAttention(attention, owner) }],
      teams: [teamListItem({ ...stored.run, usage: emptyRollup() } as never)], missions: [], now: Date.parse(at),
    });
    const state = model.live.flatMap(allAgents)[0]?.state, words = JSON.stringify({ seed, index, holder, owner, stored, prompt: attention.prompt });
    assert.equal(state, owner === "user" ? "needs-you" : "in-review", words);
    assert.equal(model.totals.waitingOnPerson, Number(state === "needs-you") + Number(stored.run.status === "blocked" && state !== "needs-you"), words);
    seen.set(`${stored.run.status} ${owner}`, (seen.get(`${stored.run.status} ${owner}`) ?? 0) + 1);
  }
  console.log(`seed ${seed}: ${JSON.stringify(Object.fromEntries([...seen].sort()))}`);
  for (const status of STATUSES) for (const owner of ["user", "coordinator"]) assert.ok((seen.get(`${status} ${owner}`) ?? 0) > 5, `${status} ${owner} was generated`);
});
