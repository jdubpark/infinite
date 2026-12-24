import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventOutbox } from "../packages/host/src/evidence/outbox.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { teamReportSchema, type LiveTeamReport } from "../packages/host/src/team-types.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

const HASH = "a".repeat(40), MERGE = "b".repeat(40), BASE = "c".repeat(40);
const REPORT_SAMPLES: Record<LiveTeamReport["kind"], LiveTeamReport> = {
  "permission-decision": { kind: "permission-decision", decisionId: randomUUID(), verdict: "approve-once", summary: "The check needs the file." },
  plan: { kind: "plan", summary: "One task", tasks: [{ id: "a", title: "Write a", instructions: "Write a.txt", paths: ["a.txt"], dependsOn: [] }] },
  explore: { kind: "explore", summary: "One scout", tasks: [{ id: "scout", title: "Survey", instructions: "Read the module", agentProfileId: "scout-profile" }] },
  read: { kind: "read", summary: "Locate callers", phases: [{ id: "survey", steps: [{ id: "callers",
    title: "Find callers", instructions: "List the callers of the exported function.", output: "locations" }] }] },
  "read-result": { kind: "read-result", output: "locations", partial: false, summary: "Found the caller",
    items: [{ path: "src/api.ts", symbols: ["handle"], role: "Calls the exported function" }] },
  findings: { kind: "findings", summary: "Found it", evidence: [{ source: "src/a.ts", observation: "Exports a" }] },
  "no-change": { kind: "no-change", summary: "Already done", evidence: [{ source: "src/a.ts", observation: "Exports a" }] },
  escalate: { kind: "escalate", agentProfileId: "stronger-agent", reason: "Needs more capability" },
  result: { kind: "result", summary: "Wrote a.txt" },
  review: { kind: "review", verdict: "approved", summary: "Looks right" },
  delivery: { kind: "delivery", headCommit: HASH, pullRequestUrl: "https://example.invalid/pull/1", mergeCommit: MERGE, summary: "Merged" },
  "delivery-repair": { kind: "delivery-repair", headCommit: HASH, summary: "Fix the merge" },
  "delivery-reconciliation": { kind: "delivery-reconciliation", headCommit: HASH, repository: "example/app", branch: "feature-a",
    baseHeadCommit: BASE, disposition: "no-publication", summary: "Nothing to publish" },
  "pull-request": { kind: "pull-request", headCommit: HASH, pullRequestUrl: "https://example.invalid/pull/1", summary: "Opened" },
  question: { kind: "question", question: "Which file?", options: [], recommendation: { answers: ["a.txt"], reason: "It holds the change." } },
  blocked: { kind: "blocked", summary: "Cannot proceed" },
  "intent-check": { kind: "intent-check", summary: "No gap found", items: [] },
  verdict: { kind: "verdict", result: "met", criteria: [{ id: "c0", state: "met", evidence: [] }] },
  judgement: { kind: "judgement", duelId: randomUUID(), preferred: "A", rubric: { a: { correctness: 4, cleanliness: 4, extensibility: 4, docs: 4 }, b: { correctness: 3, cleanliness: 3, extensibility: 3, docs: 3 } }, summary: "A meets the criteria." },
};

test("every report kind reaches member.reported", async () => {
  const schemaKinds = [...new Set(teamReportSchema.options.flatMap(option => "shape" in option ? [option.shape.kind.value] : option.options.map(nested => nested.shape.kind.value)))].sort();
  assert.deepEqual(Object.keys(REPORT_SAMPLES).sort(), schemaKinds, "one sample per report kind");
  for (const sample of Object.values(REPORT_SAMPLES)) assert.doesNotThrow(() => teamReportSchema.parse(sample));

  for (const kind of schemaKinds) {
    const f = schedulerFixture();
    const store = new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: f.key });
    try {
      f.writeTeam();
      const pm = f.run.members[0]!;
      f.report(pm.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: pm.memberId, revision: pm.revision,
        report: REPORT_SAMPLES[kind as LiveTeamReport["kind"]] });
      const teams = f.openTeam({ events: new EventOutbox(store) });
      const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };
      await scheduler.step(scheduler.record(f.run.id));
      await teams.idle();
      const reported = store.events({ runId: f.run.id, limit: 50 }).events.filter(event => event.kind === "member.reported");
      assert.equal(reported.length, 1, `one member.reported for ${kind}`);
      assert.equal(reported[0]!.data.reportKind, kind);
    } finally { store.close(); f.close(); }
  }
});

test("a refused read request persists read.refused with its refusal code", async () => {
  const f = schedulerFixture();
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: f.key });
  try {
    f.writeTeam();
    const pm = f.run.members[0]!;
    f.report(pm.sessionId, {
      requestId: randomUUID(),
      runId: f.run.id,
      memberId: pm.memberId,
      revision: pm.revision,
      report: {
        kind: "read",
        summary: "Invalid read request",
        phases: [{
          id: "survey",
          steps: [{
            id: "bad-step",
            title: "Use unknown profile",
            instructions: "Read the module.",
            output: "locations",
            agentProfileId: "no-such-profile",
          }],
        }],
      },
    });
    const teams = f.openTeam({ events: new EventOutbox(store) });
    const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };
    await scheduler.step(scheduler.record(f.run.id));
    let refused: ReturnType<EvidenceStore["events"]>["events"] = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      await teams.idle();
      refused = store.events({ runId: f.run.id, limit: 50 }).events.filter(event => event.kind === "read.refused");
      if (refused.length > 0) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(refused.length, 1, "one read.refused event is persisted");
    assert.equal(refused[0]!.memberId, pm.memberId);
    assert.equal(refused[0]!.data.code, "invalid-request");
  } finally { store.close(); f.close(); }
});
