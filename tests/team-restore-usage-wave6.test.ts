import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageConfig } from "../packages/host/src/config.js";
import { TeamSaveTracker } from "../packages/host/src/team-activity.js";
import { storedPromptSectionsEntry } from "../packages/host/src/team-prompt-sections.js";
import { TeamRestore, type RestoreHost } from "../packages/host/src/team-restore.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import { TeamError, type Stored } from "../packages/host/src/teams.js";
import { accountOf } from "../packages/host/src/usage.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { mixedLineup } from "./team-fixture.js";

function validRun(id: string): TeamRun {
  const at = "2026-10-18T10:00:00.000Z";
  return {
    id,
    projectId: "proj-1",
    provider: "demo",
    title: "Restore fixture",
    objective: "Verify team restore validation",
    parallelism: 1,
    parallelismCeiling: 4,
    revision: 1,
    status: "ready-for-review",
    createdAt: at,
    updatedAt: at,
    workspace: "/home/dev/projects/infinite",
    branch: "main",
    baseCommit: "a".repeat(40),
    tasks: [],
    members: [],
    decisions: [],
    checks: [],
    steering: [],
    events: [],
    round: 0,
  };
}

function validStored(id: string): Stored {
  return {
    run: validRun(id),
    fingerprint: "fp",
    receipts: {},
    prepared: true,
  };
}

function stoppedMember(run: TeamRun): TeamRun["members"][number] {
  return {
    runId: run.id, revision: run.revision, memberId: "m1", role: "reviewer", sessionId: "s1",
    title: "Reviewer", status: "stopped", cwd: run.workspace, baseCommit: run.baseCommit,
    prompt: "Review the change.", cursor: 0, stopRequestId: "stop-1",
  };
}

function createHost(directory: string, key: Buffer) {
  const warnings: { scope: string; error: unknown }[] = [];
  const records = new Map<string, Stored>();
  const retiredRunIds = new Set<string>();
  const host: RestoreHost = {
    directory,
    key,
    records,
    retiredRunIds,
    activity: new TeamSaveTracker(),
    entryQueue: { add: () => {} },
    entryBacklog: new Set<string>(),
    options: undefined,
    diag: {
      warnUnexpected: (scope, error) => {
        warnings.push({ scope, error });
        return true;
      },
    },
    objectiveTests: { restore: () => {} },
    verdicts: { restore: () => {} },
    save: () => {},
    event: () => {},
    recordPermissionRecoveryStep: () => {},
    finishPermissionRecovery: () => {},
    finishLinkedPermissionRecovery: () => {},
    trackBlocked: () => {},
    admitBlockedDeliveryRecovery: () => {},
    flushOutbox: () => true,
    drainEntries: () => {},
  };
  return { host, warnings, records, retiredRunIds };
}

test("TeamRestore.restore rejects malformed retired.sealed payloads with invalid-team-retired", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave6-retired-"));
  const key = randomBytes(32);

  try {
    const malformedRetired: unknown[] = [
      null,
      { retired: [] },
      "not-an-array",
      ["not-a-uuid"],
      [randomUUID(), "bad-id"],
    ];
    for (const payload of malformedRetired) {
      const dir = mkdtempSync(join(root, "case-"));
      writeSealed(join(dir, "retired.sealed"), key, "team:retired", payload);
      const { host } = createHost(dir, key);
      const restore = new TeamRestore(host);
      assert.throws(
        () => restore.restore(),
        (error: unknown) => error instanceof TeamError && error.code === "invalid-team-retired",
      );
    }

    const validDir = mkdtempSync(join(root, "valid-"));
    const retiredA = randomUUID();
    const retiredB = randomUUID();
    writeSealed(join(validDir, "retired.sealed"), key, "team:retired", [retiredA, retiredB]);
    const { host, retiredRunIds } = createHost(validDir, key);
    new TeamRestore(host).restore();
    assert.deepEqual([...retiredRunIds], [retiredA, retiredB]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TeamRestore.restore rejects malformed sealed team records with invalid-team-record", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave6-record-"));
  const key = randomBytes(32);
  const id = randomUUID();
  const otherId = randomUUID();

  try {
    const base = validStored(id);
    const { run: _run, ...missingRun } = base;
    const member = stoppedMember(base.run);
    const pending = { id: "p1", kind: "result", revision: 1 };
    const malformedPayloads: unknown[] = [
      null,
      [],
      missingRun,
      validStored(otherId),
      { ...base, run: { ...base.run, status: 42 } },
      { ...base, run: { ...base.run, members: {} } },
      { ...base, run: { ...base.run, members: [null] } },
      { ...base, run: { ...base.run, members: [{ memberId: "m1" }] } },
      ...["unknown", "__proto__"].map(role => ({ ...base, run: { ...base.run, members: [{ ...member, role }] } })),
      ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(revision => ({ ...base, run: { ...base.run, revision } })),
      { ...base, run: { ...base.run, checks: "bad" } },
      { ...base, run: { ...base.run, checks: [null] } },
      { ...base, run: { ...base.run, tasks: [null] } },
      ...[{ limitSwitches: "bad" }, { limitSwitches: [null] }, { ownerRating: 1 }, { escalation: [] }]
        .map(fields => ({ ...base, run: { ...base.run, tasks: [{ id: "t1", ...fields }] } })),
      ...["publication", "discovery", "deliveryReceipt", "pullRequest", "changes", "assessment", "blackboard", "linear"]
        .map(field => ({ ...base, run: { ...base.run, [field]: "bad" } })),
      { ...base, run: { ...base.run, publication: { failure: "bad" } } },
      { ...base, run: { ...base.run, publication: { failure: { at: {} } } } },
      { ...base, run: { ...base.run, recovery: {} } },
      { ...base, run: { ...base.run, recovery: { source: { reason: "interrupted", at: {} } } } },
      { ...base, run: { ...base.run, tasks: [{ id: "t1", limitSwitches: [{ at: [] }] }] } },
      ...["memberPromptSections", "unfencedAnswers", "census", "verificationRecovery"].map(field => ({ ...base, [field]: "bad" })),
      { ...base, unfencedAnswers: ["answer", 1] },
      { ...base, pending: null },
      ...[
        { id: "" }, { kind: "bad" }, { kind: "__proto__" }, { revision: -1 }, { revision: 1.5 }, { revision: Number.MAX_SAFE_INTEGER + 1 },
        { source: [] }, { source: {} }, { failure: null }, { failure: { at: "now" } }, { failure: { reason: "stopped" } },
      ].map(fields => ({ ...base, pending: { ...pending, ...fields } })),
      { ...base, receipts: [] },
      { ...base, receipts: null },
      { ...base, receipts: "bad" },
    ];

    for (const payload of malformedPayloads) {
      const dir = mkdtempSync(join(root, "case-"));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeSealed(join(dir, `${id}.sealed`), key, `team:${id}`, payload);
      const { host, records } = createHost(dir, key);
      const restore = new TeamRestore(host);
      assert.throws(
        () => restore.restore(),
        (error: unknown) => error instanceof TeamError && error.code === "invalid-team-record",
        JSON.stringify(payload),
      );
      assert.equal(records.size, 0);
    }

    const validDir = mkdtempSync(join(root, "valid-"));
    writeSealed(join(validDir, `${id}.sealed`), key, `team:${id}`, {
      ...base,
      answersMarked: false,
      run: { ...base.run, permissionDecisions: [{ status: "uncertain" } as never] },
    });
    const { host, records } = createHost(validDir, key);
    new TeamRestore(host).restore();
    assert.equal(records.get(id)?.run.id, id);
    assert.equal(records.get(id)?.unfencedAnswers, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TeamRestore.restore strips unknown Stored keys and reserved run keys while preserving persisted state", t => {
  const dir = mkdtempSync(join(tmpdir(), "inf-wave6-fields-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = randomUUID(), key = randomBytes(32);
  const run = validRun(id);
  run.status = "paused";
  run.revision = 0;
  run.intentCheck = "on";
  run.register = "on";
  const member = stoppedMember(run);
  run.members.push(member);
  const { workspace, revision, baseCommit: head, createdAt: at } = run;
  const { memberId, sessionId, prompt } = member;
  run.recovery = { attempts: 1, status: "complete", source: { code: "agent-blocked", memberId, revision, reason: "interrupted", at } };
  const witness = { boot: "fixture", processes: [], sessions: [], groups: [] };
  const stored = {
    run, prepared: true, fingerprint: "fp", receipts: { request: "accepted" }, root: workspace, anchor: head,
    goalPlanCorrectionRevision: revision, deliveryReviewLineage: { headCommit: head, families: [], unknown: false },
    deliveryReviewApproval: { reviewerMemberId: memberId, revision, round: 0, headCommit: head },
    retention: { status: run.status, statusAt: at, integratedAt: {}, removalErrors: {} },
    census: { pendingId: "p1", at, state: "ended" }, leftover: { since: at, witness },
    outbox: [], ledgerStatus: run.status, permissionTaskEnded: true, ledgerBlockSource: memberId, ledgerGap: { dropped: 1, firstAt: at },
    pending: { id: "p1", kind: "check", revision, witness, failure: { reason: "interrupted", at },
      source: { memberId, role: member.role, cwd: workspace, baseCommit: head, headCommit: head, workspace: "integration" } },
    verificationRecovery: { pendingId: "p1", pendingKind: "check", revision, headCommit: head, failure: "verification-changed-files" },
    halt: "pause", ownerHalt: { reason: "paused" }, unfencedAnswers: ["answer"], answersMarked: true,
    deliveryAttempt: { memberId, revision, headCommit: head }, continuationHead: { revision, headCommit: head },
    checkHead: head, checkObservations: [], source: { path: workspace, head },
    handoffPolicy: { sourceSessionId: sessionId, projectId: run.projectId, path: workspace, userRequest: run.objective,
      lineup: mixedLineup, project: { establishChecks: true, checks: [] }, workspaceDir: workspace, maxMinutes: 60, maxMembers: 16, parallelism: 2 },
    goalExtensions: { extension: { deadlineAt: at, ceilingAt: at } },
    ratings: { rating: { fingerprint: "rating", result: { score: 4, at } } }, ledgerReplaces: { replacement: { memberId, cause: "stall" } },
    objectiveRecord: null, objectiveNotice: "record-invalid", intentCheck: { revision, planMemberId: memberId, status: "done", failures: 0 },
    register: { drops: { "record-unavailable": 1 } },
    verdict: { verdictId: "v1", revision, head, kind: "reviewed", status: "done", failures: 0, receiptsFrom: at },
    reviewIntake: { intents: [], handled: [], accepted: 0 },
    memberPromptSections: { [memberId]: storedPromptSectionsEntry(prompt, [{ kind: "text", text: prompt }]) },
    readFindings: {},
    readSpecs: {},
  } satisfies Required<Stored>;
  const reserved = { ["__proto__"]: {}, constructor: "untrusted", prototype: "untrusted" };
  writeSealed(join(dir, `${id}.sealed`), key, `team:${id}`, {
    ...stored, ...reserved, extraTopLevel: "dropped", run: { ...run, ...reserved },
    memberPromptSections: { ...stored.memberPromptSections, removedMember: null },
  });
  const { host, records } = createHost(dir, key);
  new TeamRestore(host).restore();
  assert.deepEqual(records.get(id), stored);
});

test("TeamRestore.sealedRun warns on malformed payloads, stays quiet on ENOENT, and returns valid runs", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave6-sealed-run-"));
  const key = randomBytes(32);
  const missingId = randomUUID();
  const validId = randomUUID();
  const otherId = randomUUID();

  try {
    const { host, warnings } = createHost(root, key);
    const restore = new TeamRestore(host);

    assert.equal(restore.sealedRun(missingId), undefined);
    assert.equal(warnings.length, 0);

    const malformedCases: unknown[] = [
      null,
      { run: "bad" },
      validStored(otherId),
      { ...validStored(otherId), run: { ...validRun(otherId), members: [null] } },
      { ...validStored(otherId), run: { ...validRun(otherId), checks: [null] } },
    ];
    for (const payload of malformedCases) {
      const badId = randomUUID();
      const shaped = payload && typeof payload === "object" && "run" in payload && typeof (payload as { run?: unknown }).run === "object" && (payload as { run: { id?: string } }).run && (payload as { run: { id?: string } }).run.id === otherId && (Array.isArray((payload as { run: { members?: unknown } }).run.members) && (payload as { run: { members: unknown[] } }).run.members[0] === null || Array.isArray((payload as { run: { checks?: unknown } }).run.checks) && (payload as { run: { checks: unknown[] } }).run.checks[0] === null)
        ? { ...(payload as Record<string, unknown>), run: { ...(payload as { run: Record<string, unknown> }).run, id: badId } }
        : payload;
      const before = warnings.length;
      writeSealed(join(root, `${badId}.sealed`), key, `team:${badId}`, shaped);
      assert.equal(restore.sealedRun(badId), undefined);
      assert.equal(warnings.length, before + 1);
      assert.equal(warnings[before]?.scope, "sealed-run");
      assert.ok(warnings[before]?.error instanceof TeamError);
      assert.equal((warnings[before]?.error as TeamError).code, "invalid-team-record");
    }

    const valid = validStored(validId);
    writeSealed(join(root, `${validId}.sealed`), key, `team:${validId}`, valid);
    const beforeValid = warnings.length;
    const loaded = restore.sealedRun(validId);
    assert.equal(warnings.length, beforeValid);
    assert.deepEqual(loaded, valid.run);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("accountOf handles exact, wildcard, regex-metacharacter, fallback, and cache eviction across 600+ patterns", () => {
  const accounts: UsageConfig["accounts"] = {
    exact: { kind: "metered", match: ["exact-provider/exact-model"] },
    prefix: { kind: "metered", match: ["*/suffix-model"] },
    suffix: { kind: "metered", match: ["prefix-provider/*"] },
    middle: { kind: "subscription", match: ["mid-*/model-*-v1"] },
    special: { kind: "metered", match: ["dot.plus+caret^dollar$(paren)[brack]{brace}|slash\\/*"] },
  };

  assert.equal(accountOf("exact-provider", "exact-model", accounts), "exact");
  assert.equal(accountOf("exact-provider", "other-model", accounts), "exact-provider");
  assert.equal(accountOf("any-provider", "suffix-model", accounts), "prefix");
  assert.equal(accountOf("prefix-provider", "anything", accounts), "suffix");
  assert.equal(accountOf("mid-alpha", "model-beta-v1", accounts), "middle");
  assert.equal(accountOf("mid-alpha", "model-beta-v2", accounts), "mid-alpha");
  assert.equal(
    accountOf("dot.plus+caret^dollar$(paren)[brack]{brace}|slash\\", "model-1", accounts),
    "special",
  );
  assert.equal(
    accountOf("dotXplus+caret^dollar$(paren)[brack]{brace}|slash\\", "model-1", accounts),
    "dotXplus+caret^dollar$(paren)[brack]{brace}|slash\\",
  );
  assert.equal(accountOf("unknown-provider", "unknown-model", accounts), "unknown-provider");

  const manyAccounts: UsageConfig["accounts"] = {};
  for (let i = 0; i < 650; i += 1) {
    manyAccounts[`acct-${i}`] = { kind: "metered", match: [`prov-${i}/mod-*`] };
  }
  for (let i = 0; i < 650; i += 1) {
    assert.equal(accountOf(`prov-${i}`, "mod-1", manyAccounts), `acct-${i}`);
  }
  assert.equal(accountOf("prov-0", "mod-2", manyAccounts), "acct-0");
  assert.equal(accountOf("prov-649", "mod-2", manyAccounts), "acct-649");
  assert.equal(accountOf("prov-999", "mod-1", manyAccounts), "prov-999");
});
