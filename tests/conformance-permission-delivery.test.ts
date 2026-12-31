import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { checkTrace, type Scenario } from "../packages/host/src/conformance/check.js";
import {
  PERMISSION_DELIVERY_VOCABULARY,
  PERM_REFUSAL_REASONS,
} from "../packages/host/src/conformance/permission-delivery-machine.js";
import type {
  PermissionInteractiveTarget,
  PermissionOutcome,
} from "../packages/host/src/permission-agent-types.js";
import type { InterruptClass } from "../packages/host/src/permission-policy.js";
import { buildAllConformanceFixtures, renumber } from "./fixtures/conformance-builders.js";
import {
  assertFail,
  assertPass,
  createPermHarness,
  makeRequest,
  mulberry32,
  SimulatedCrash,
  type LiveCheck,
} from "./fixtures/conformance-permission-harness.js";

const DEFAULT_SEEDS = 12;
const ONLY = process.env.CONFORMANCE_PERM_SEED;
const COUNT = Number(process.env.CONFORMANCE_PERM_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.CONFORMANCE_PERM_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "CONFORMANCE_PERM_* take integers");
const DEFAULT_CORPUS = ONLY === undefined && COUNT === DEFAULT_SEEDS && BASE_SEED === 1;

async function runPermCrashCut(
  h: ReturnType<typeof createPermHarness>,
  reqId: string,
  decId: string,
  point: "after-commit1" | "during-send" | "after-answer",
) {
  let answerCalls = 0;
  let crashActive = true;
  let reachedSend!: () => void;
  const sendReached = new Promise<void>(resolve => { reachedSend = resolve; });
  const target: PermissionInteractiveTarget = {
    request: makeRequest(reqId),
    check: async () => ({ ok: true, accept: 0, reject: 1 }),
    answer: async () => {
      answerCalls += 1;
      if (crashActive && point === "during-send") {
        reachedSend();
        return new Promise<never>(() => {});
      }
      return "delivered";
    },
  };
  if (point === "after-commit1") {
    const origRecord = h.sink.record.bind(h.sink);
    h.sink.record = (machine, entity, kind, payload) => {
      if (crashActive && kind === "perm.send") throw new SimulatedCrash(point);
      origRecord(machine, entity, kind, payload);
    };
    try { await h.service.handle(target); }
    finally { h.sink.record = origRecord; }
    assert.equal(answerCalls, 0);
  } else if (point === "during-send") {
    void h.service.handle(target);
    await sendReached;
    assert.equal(answerCalls, 1);
  } else {
    const origRecord = h.sink.record.bind(h.sink);
    h.sink.record = (machine, entity, kind, payload) => {
      origRecord(machine, entity, kind, payload);
      if (crashActive && kind === "perm.answer") throw new SimulatedCrash(point);
    };
    try { await h.service.handle(target); }
    finally { h.sink.record = origRecord; }
    assert.equal(answerCalls, 1);
  }
  assert.deepEqual(h.readSqlState(reqId, decId), { ledger: "intent", journal: "intent" });
  crashActive = false;
  h.crashAndRestart(point);
  h.observe(reqId, decId);
  await h.service.handle(target);
  assert.equal(answerCalls, point === "after-commit1" ? 0 : 1);
}

test("PS1 and PS2: allow and reject deliver once after durable intent and clear unknown after Commit 2", async () => {
  for (const mode of ["allow", "reject"] as const) {
    const h = createPermHarness({
      decide: async () => mode === "allow"
        ? { kind: "allow", decisionId: `dec-${mode}`, strongTier: true }
        : { kind: "reject", decisionId: `dec-${mode}`, code: "unrelated", notice: "Rejected." },
    });
    try {
      const reqId = `req-${mode}`;
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-0001");
      const target: PermissionInteractiveTarget = {
        request: makeRequest(reqId),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async (_opt, _dec, _notice, current) => {
          assert.equal(current?.(), true);
          return "delivered";
        },
      };
      await h.service.handle(target);
      h.observe(reqId, `dec-${mode}`);
      assertPass(h.sink.steps(), {
        name: mode === "allow" ? "PS1" : "PS2",
        machine: "permission-delivery",
        outcome: "terminal",
        required: [
          { kind: "perm.commit1" },
          { kind: "perm.send", where: { choice: mode === "allow" ? "accept" : "reject" } },
          { kind: "perm.answer", where: { answered: "delivered" } },
          { kind: "perm.commit2", where: { ledger: "receipt" } },
          { kind: "perm.unknown-cleared" },
        ],
      }, mode);
    } finally { h.close(); }
  }
});

test("PS3: confirmed refusedBeforeSend allows one safe retry to receipt (typed fixture)", () => {
  const ps3 = buildAllConformanceFixtures().find(fixture => fixture.name === "ps3");
  assert.ok(ps3);
  assertPass(ps3.steps, ps3.scenario, "PS3");
});

test("PS4: uncertain terminal state fences subsequent handle to perm.recovered without resend", async () => {
  const h = createPermHarness({ decide: async () => ({ kind: "allow", decisionId: "dec-ps4", strongTier: false }) });
  try {
    const reqId = "req-ps4";
    h.emitRequest(reqId);
    h.setAuthority(reqId, "auth-0001");
    const target: PermissionInteractiveTarget = {
      request: makeRequest(reqId),
      check: async () => ({ ok: true, accept: 0, reject: 1 }),
      answer: async () => "uncertain",
    };
    await h.service.handle(target);
    h.crashAndRestart("after-commit2");
    h.observe(reqId, "dec-ps4");
    await h.service.handle(target);
    assertPass(h.sink.steps(), {
      name: "PS4",
      machine: "permission-delivery",
      outcome: "terminal",
      required: [
        { kind: "perm.commit2", where: { ledger: "uncertain" } },
        { kind: "perm.prior", where: { state: "uncertain" } },
        { kind: "perm.recovered" },
      ],
      forbidden: [{ kind: "perm.send", maxCount: 1 }],
    }, "PS4");
  } finally { h.close(); }
});

test("PS5, PS6, PS7, PS8, PS13: early-refusal scenarios never commit intent or send", async () => {
  {
    const h = createPermHarness();
    try {
      const reqId = "req-ps5";
      h.emitRequest(reqId);
      await h.service.handle({
        request: makeRequest(reqId),
        check: async () => ({ ok: false, stale: true, reason: "closed" }),
        answer: async () => "delivered",
      });
      h.observe(reqId);
      assertPass(h.sink.steps(), {
        name: "PS5",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "perm.check", where: { phase: "before", ok: false, stale: true } },
          { kind: "perm.refused-before-intent", where: { reason: "before-stale", kind: "none" } },
        ],
        forbidden: [{ kind: "perm.commit1" }],
      }, "PS5");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "owner", decisionId: "dec-ps6", interruptClass: "money" }),
    });
    try {
      const reqId = "req-ps6";
      h.emitRequest(reqId, "money");
      h.setAuthority(reqId, "auth-0001");
      await h.service.handle({
        request: makeRequest(reqId),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async () => "delivered",
      });
      assertPass(h.sink.steps(), {
        name: "PS6",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "perm.request", where: { requestClass: "money" } },
          { kind: "perm.decision", where: { outcome: "owner" } },
          { kind: "perm.refused-before-intent", where: { reason: "owner" } },
        ],
        forbidden: [{ kind: "perm.send" }],
      }, "PS6");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-ps7", strongTier: false }),
    });
    try {
      const reqId = "req-ps7";
      h.emitRequest(reqId, "none", true);
      h.setAuthority(reqId, "auth-0001");
      await h.service.handle({
        request: makeRequest(reqId, { destructive: { pattern: "rm -rf" } }),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async () => "delivered",
      });
      assert.deepEqual(h.readSqlState(reqId, "dec-ps7"), { ledger: "refusal", journal: "refusal" });
      assertPass(h.sink.steps(), {
        name: "PS7",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [{ kind: "perm.refused-before-intent", where: { reason: "destructive-light-tier", kind: "refusal" } }],
        forbidden: [{ kind: "perm.commit1" }],
      }, "PS7");
      h.observe(reqId, "dec-ps7");
      assertPass(h.sink.steps(), {
        name: "PS7-observed-atomic",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [{ kind: "perm.observed", where: { ledger: "refusal", journal: "refusal" } }],
      }, "PS7-observed-atomic");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-ps8", strongTier: false }),
    });
    try {
      const reqId = "req-ps8";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-0001");
      let checks = 0;
      await h.service.handle({
        request: makeRequest(reqId),
        check: async () => {
          checks += 1;
          if (checks === 2) h.setAuthority(reqId, "auth-0002");
          return { ok: true, accept: 0, reject: 1 };
        },
        answer: async () => "delivered",
      });
      assertPass(h.sink.steps(), {
        name: "PS8",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "perm.authority" },
          { kind: "perm.applicable", where: { site: "gate", applicable: false } },
          { kind: "perm.refused-before-intent", where: { reason: "not-applicable", kind: "refusal" } },
        ],
        forbidden: [{ kind: "perm.commit1" }],
      }, "PS8");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-ps13", strongTier: false }),
      ledgerSetOverride: () => { throw new Error("SQLITE_FULL"); },
    });
    try {
      const reqId = "req-ps13";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-0001");
      await h.service.handle({
        request: makeRequest(reqId),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async () => "delivered",
      });
      h.observe(reqId, "dec-ps13");
      assertPass(h.sink.steps(), {
        name: "PS13",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "perm.commit1-failed" },
          { kind: "perm.observed", where: { ledger: "none" } },
        ],
        forbidden: [{ kind: "perm.send" }],
      }, "PS13");
    } finally { h.close(); }
  }
});

test("PS9, PS10, PS11: crash cuts after Commit 1, during send, and after answer recover without resend", async () => {
  for (const [name, point] of [["PS9", "after-commit1"], ["PS10", "during-send"], ["PS11", "after-answer"]] as const) {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: `dec-${name}`, strongTier: false }),
    });
    try {
      const reqId = `req-${name}`;
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-0001");
      await runPermCrashCut(h, reqId, `dec-${name}`, point);
      assertPass(h.sink.steps(), {
        name,
        machine: "permission-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "perm.commit1" },
          ...(point !== "after-commit1" ? [{ kind: "perm.send" }] : []),
          ...(point === "after-answer" ? [{ kind: "perm.answer" }] : []),
          { kind: "host.crash", where: { point } },
          { kind: "host.restart" },
          { kind: "perm.observed", where: { ledger: "intent", journal: "intent" } },
          { kind: "perm.prior", where: { state: "intent" } },
          { kind: "perm.recovered" },
        ],
        forbidden: point === "after-commit1" ? [{ kind: "perm.send" }] : [{ kind: "perm.send", maxCount: 1 }],
      }, name);
    } finally { h.close(); }
  }
});

test("PS12 and PS14: commit2-failed preserves unknown fence, and live revocation inside answer refuses cleanly", async () => {
  {
    let writes = 0;
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-ps12", strongTier: false }),
      ledgerSetOverride: (real, id, entry) => {
        writes += 1;
        if (writes === 2) throw new Error("SQLITE_FULL disk full");
        real(id, entry);
      },
    });
    try {
      const reqId = "req-ps12";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-0001");
      let checks = 0;
      const target: PermissionInteractiveTarget = {
        request: makeRequest(reqId),
        check: async () => {
          checks += 1;
          if (checks === 3) return { ok: false, stale: false, reason: "human control" };
          return { ok: true, accept: 0, reject: 1 };
        },
        answer: async () => "refused",
      };
      await h.service.handle(target);
      h.advance(31_000);
      await h.service.handle(target);
      assertPass(h.sink.steps(), {
        name: "PS12",
        machine: "permission-delivery",
        outcome: "terminal",
        required: [
          { kind: "perm.commit2-failed" },
          { kind: "perm.prior", where: { unknown: true } },
          { kind: "perm.recovered" },
        ],
        forbidden: [{ kind: "perm.unknown-cleared" }],
      }, "PS12");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-ps14", strongTier: false }),
    });
    try {
      const reqId = "req-ps14";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-0001");
      const target: PermissionInteractiveTarget = {
        request: makeRequest(reqId),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async (_opt, _dec, _notice, current) => {
          h.setAuthority(reqId, "auth-0002");
          assert.equal(current?.(), false);
          return "refused";
        },
      };
      await h.service.handle(target);
      h.observe(reqId, "dec-ps14");
      assertPass(h.sink.steps(), {
        name: "PS14",
        machine: "permission-delivery",
        outcome: "terminal",
        required: [
          { kind: "perm.commit1" },
          { kind: "perm.authority" },
          { kind: "perm.send" },
          { kind: "perm.applicable", where: { site: "answer", applicable: false } },
          { kind: "perm.answer", where: { answered: "refused", refusedBeforeSend: false } },
          { kind: "perm.commit2", where: { ledger: "refusal" } },
        ],
        forbidden: [{ kind: "perm.answer", where: { answered: "delivered" } }],
      }, "PS14");
    } finally { h.close(); }
  }
});

test("Red mutants M-PD1a through M-PD9 and tightened live/choice/applicability/journal guards", async () => {
  {
    const h = createPermHarness({ decide: async () => ({ kind: "allow", decisionId: "dec-m1a", strongTier: false }) });
    try {
      h.emitRequest("req-m1a");
      h.setAuthority("req-m1a", "auth-1");
      await h.service.handle({
        request: makeRequest("req-m1a"),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async (_o, _d, _n, current) => { current?.(); return "delivered"; },
      });
      const base = h.sink.steps();
      const droppedCommit1 = renumber(base.filter(step => step.kind !== "perm.commit1"));
      assertFail(droppedCommit1, { name: "M-PD1a", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.send" }] }, "IllegalTransition", "PD1", "M-PD1a");

      const failedLive = renumber(base.map(step => step.kind === "perm.check" && step.payload.phase === "live"
        ? { ...step, payload: { ...step.payload, ok: false } }
        : step));
      assertFail(failedLive, { name: "M-PD1-live-failed", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.send" }] }, "IllegalTransition", "PD1", "M-PD1-live-failed");

      const missingLive = renumber(base.filter(step => !(step.kind === "perm.check" && step.payload.phase === "live")));
      assertFail(missingLive, { name: "M-PD1-live-missing", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.send" }] }, "IllegalTransition", "PD1", "M-PD1-live-missing");

      const wrongChoice = renumber(base.map(step => step.kind === "perm.send"
        ? { ...step, payload: { ...step.payload, choice: "reject" } }
        : step));
      assertFail(wrongChoice, { name: "M-PD1-choice-mismatch", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.send" }] }, "IllegalTransition", "PD1", "M-PD1-choice-mismatch");

      const negAnswerApp = renumber(base.map(step => step.kind === "perm.applicable" && step.payload.site === "answer"
        ? { ...step, payload: { ...step.payload, applicable: false } }
        : step));
      assertFail(negAnswerApp, { name: "M-PD2-neg-answer-app", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.answer" }] }, "AuthorityStale", "PD2", "M-PD2-neg-answer-app");

      const ansAppIdx = base.findIndex(step => step.kind === "perm.applicable" && step.payload.site === "answer");
      const crossDecApp = renumber([
        ...base.slice(0, ansAppIdx),
        { ...base[ansAppIdx]!, payload: { ...base[ansAppIdx]!.payload, applicable: false } },
        { ...base[ansAppIdx]!, payload: { ...base[ansAppIdx]!.payload, decisionId: "dec-other", applicable: true } },
        ...base.slice(ansAppIdx + 1),
      ]);
      assertFail(crossDecApp, { name: "M-PD2-wrong-decision-app", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.answer" }] }, "AuthorityStale", "PD2", "M-PD2-wrong-decision-app");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-m1b", strongTier: false }),
      ledgerSetOverride: (real, id, entry) => {
        if (entry.state === "intent") return;
        real(id, entry);
      },
    });
    try {
      const reqId = "req-m1b";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-1");
      let sent!: () => void;
      const sendReached = new Promise<void>(resolve => { sent = resolve; });
      void h.service.handle({
        request: makeRequest(reqId),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async () => { sent(); return new Promise<never>(() => {}); },
      });
      await sendReached;
      h.crashAndRestart("during-send");
      h.observe(reqId, "dec-m1b");
      assertFail(h.sink.steps(), { name: "M-PD1b", machine: "permission-delivery", outcome: "crash-cut", required: [{ kind: "perm.observed" }] }, "StateMismatch", "PD7", "M-PD1b");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-m2", strongTier: false }),
      ignoreAuthority: true,
    });
    try {
      const reqId = "req-m2";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-1");
      await h.service.handle({
        request: makeRequest(reqId),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async (_o, _d, _n, current) => {
          h.setAuthority(reqId, "auth-2");
          current?.();
          return "delivered";
        },
      });
      assertFail(h.sink.steps(), { name: "M-PD2", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.answer" }] }, "AuthorityStale", "PD2", "M-PD2");
    } finally { h.close(); }
  }
  {
    let attempt = 0;
    const h = createPermHarness({ decide: async () => ({ kind: "allow", decisionId: `dec-m3-${++attempt}`, strongTier: false }) });
    try {
      const reqId = "req-m3";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-1");
      let checks = 0;
      const target: PermissionInteractiveTarget = {
        request: makeRequest(reqId),
        check: async () => (++checks === 3 ? { ok: false, stale: false, reason: "busy" } : { ok: true, accept: 0, reject: 1 }),
        answer: async () => (attempt === 1 ? "refused" : "delivered"),
      };
      await h.service.handle(target);
      h.advance(31_000);
      await h.service.handle(target);
      assertFail(h.sink.steps(), { name: "M-PD3", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.send" }] }, "DuplicateDispatch", "PD3", "M-PD3");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: `dec-m3u-${randomUUID().slice(0, 6)}`, strongTier: false }),
      ledgerGetOverride: real => (real?.state === "uncertain" ? undefined : real),
    });
    try {
      const reqId = "req-m3u";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-1");
      const target: PermissionInteractiveTarget = {
        request: makeRequest(reqId),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async () => "uncertain",
      };
      await h.service.handle(target);
      h.crashAndRestart("after-commit2");
      await h.service.handle(target);
      assertFail(h.sink.steps(), { name: "M-PD3-uncertain-get", machine: "permission-delivery", outcome: "crash-cut", required: [{ kind: "perm.send" }] }, "StateMismatch", "PD4", "M-PD3-uncertain-get");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-m4a", strongTier: false }),
      ledgerGetOverride: real => (real?.state === "intent" ? { ...real, state: "refusal" } : real),
    });
    try {
      const reqId = "req-m4a";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-1");
      let sent!: () => void;
      const sendReached = new Promise<void>(resolve => { sent = resolve; });
      void h.service.handle({
        request: makeRequest(reqId),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async () => { sent(); return new Promise<never>(() => {}); },
      });
      await sendReached;
      h.crashAndRestart("during-send");
      await h.service.handle({ request: makeRequest(reqId), check: async () => ({ ok: true, accept: 0, reject: 1 }), answer: async () => "delivered" });
      assertFail(h.sink.steps(), { name: "M-PD4a", machine: "permission-delivery", outcome: "crash-cut", required: [{ kind: "perm.prior" }] }, "StateMismatch", "PD4", "M-PD4a");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({ decide: async () => ({ kind: "allow", decisionId: "dec-m6", strongTier: false }) });
    try {
      const reqId = "req-m6";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-1");
      await h.service.handle({ request: makeRequest(reqId), check: async () => ({ ok: true, accept: 0, reject: 1 }), answer: async () => "uncertain" });
      h.realLedger.set(reqId, { sessionId: "sess-perm", decisionId: "dec-m6", state: "receipt" });
      h.journal.appendDelivery({ decisionId: "dec-m6", at: new Date().toISOString(), kind: "receipt" });
      h.observe(reqId, "dec-m6");
      assertFail(h.sink.steps(), { name: "M-PD6", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.observed" }] }, "StateMismatch", "PD6", "M-PD6");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-m7a", strongTier: false }),
      journalThrowOnIntent: true,
    });
    try {
      const reqId = "req-m7a";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-1");
      await h.service.handle({ request: makeRequest(reqId), check: async () => ({ ok: true, accept: 0, reject: 1 }), answer: async () => "delivered" });
      h.observe(reqId, "dec-m7a");
      assertFail(h.sink.steps(), { name: "M-PD7-intent", machine: "permission-delivery", outcome: "early-refusal", required: [{ kind: "perm.observed" }] }, "StateMismatch", "PD7", "M-PD7-intent");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-m7b", strongTier: false }),
      ledgerSetOverride: () => {},
    });
    try {
      const reqId = "req-m7b";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-1");
      let checks = 0;
      await h.service.handle({
        request: makeRequest(reqId),
        check: async () => (++checks === 1 ? { ok: true, accept: 0, reject: 1 } : { ok: false, stale: false, reason: "human control" }),
        answer: async () => "delivered",
      });
      h.observe(reqId, "dec-m7b");
      assertFail(h.sink.steps(), { name: "M-PD7-live-not-ok", machine: "permission-delivery", outcome: "early-refusal", required: [{ kind: "perm.observed" }] }, "StateMismatch", "PD7", "M-PD7-live-not-ok");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({
      decide: async () => ({ kind: "allow", decisionId: "dec-m7c2", strongTier: false }),
      journalThrowOnKind: "refusal",
    });
    try {
      const reqId = "req-m7c2";
      h.emitRequest(reqId);
      h.setAuthority(reqId, "auth-1");
      let checks = 0;
      let answerCalls = 0;
      const target: PermissionInteractiveTarget = {
        request: makeRequest(reqId),
        check: async () => (++checks === 3 ? { ok: false, stale: false, reason: "busy" } : { ok: true, accept: 0, reject: 1 }),
        answer: async () => { answerCalls += 1; return "refused"; },
      };
      await h.service.handle(target);
      const afterFirst = h.sink.steps();
      assert.equal(afterFirst.some(st => st.kind === "perm.commit2-failed"), true);
      assert.equal(afterFirst.some(st => st.kind === "perm.commit2" || st.kind === "perm.unknown-cleared"), false);
      assert.deepEqual(h.readSqlState(reqId, "dec-m7c2"), { ledger: "refusal", journal: "intent" });
      h.observe(reqId, "dec-m7c2");
      assertFail(h.sink.steps(), { name: "M-PD7-commit2-journal-fail", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.observed" }] }, "StateMismatch", "PD7", "M-PD7-commit2-journal-fail");
      h.advance(31_000);
      await h.service.handle(target);
      assert.equal(answerCalls, 1);
      assert.equal(h.sink.steps().some(st => st.kind === "perm.prior" && st.payload.unknown === true), true);
      assert.equal(h.sink.steps().some(st => st.kind === "perm.recovered"), true);
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({ decide: async () => ({ kind: "allow", decisionId: "dec-m8a", strongTier: true }) });
    try {
      const reqId = "req-m8a";
      h.emitRequest(reqId, "money");
      h.setAuthority(reqId, "auth-1");
      await h.service.handle({ request: makeRequest(reqId), check: async () => ({ ok: true, accept: 0, reject: 1 }), answer: async () => "delivered" });
      assertFail(h.sink.steps(), { name: "M-PD8a", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.send" }] }, "ForbiddenTransition", "PD8", "M-PD8a");
    } finally { h.close(); }
  }
  {
    const h = createPermHarness({ decide: async () => ({ kind: "allow", decisionId: "dec-m8b", strongTier: false }) });
    try {
      const reqId = "req-m8b";
      h.emitRequest(reqId, "none", true);
      h.setAuthority(reqId, "auth-1");
      await h.service.handle({ request: makeRequest(reqId), check: async () => ({ ok: true, accept: 0, reject: 1 }), answer: async () => "delivered" });
      assertFail(h.sink.steps(), { name: "M-PD8b", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.send" }] }, "ForbiddenTransition", "PD8", "M-PD8b");
    } finally { h.close(); }
  }
});

test("M-PD7 live atomic transactional green control (EvidenceDeliveryStore Commit 1 rollback)", async () => {
  const h = createPermHarness({
    useAtomicStore: true,
    decide: async () => ({ kind: "allow", decisionId: "dec-m7-green", strongTier: false }),
    journalThrowOnIntent: true,
  });
  try {
    const reqId = "req-m7-green";
    h.emitRequest(reqId);
    h.setAuthority(reqId, "auth-1");
    await h.service.handle({ request: makeRequest(reqId), check: async () => ({ ok: true, accept: 0, reject: 1 }), answer: async () => "delivered" });
    h.observe(reqId, "dec-m7-green");
    assertPass(h.sink.steps(), {
      name: "M-PD7-green",
      machine: "permission-delivery",
      outcome: "early-refusal",
      required: [{ kind: "perm.observed", where: { ledger: "refusal", journal: "refusal" } }],
    }, "M-PD7-green");
  } finally { h.close(); }
});

type SeedScript =
  | "terminal-accept"
  | "terminal-reject"
  | "terminal-refused-stale"
  | "terminal-commit2-failed"
  | "early-refusal-run"
  | "early-refusal-deliver"
  | "early-refusal-commit1-failed"
  | "crash-before-commit1"
  | "crash-after-commit1"
  | "crash-during-send"
  | "crash-after-answer"
  | "crash-after-commit2";

const SEED_SCRIPTS: readonly SeedScript[] = [
  "terminal-accept",
  "terminal-reject",
  "terminal-refused-stale",
  "terminal-commit2-failed",
  "early-refusal-run",
  "early-refusal-deliver",
  "early-refusal-commit1-failed",
  "crash-before-commit1",
  "crash-after-commit1",
  "crash-during-send",
  "crash-after-answer",
  "crash-after-commit2",
];

async function runPermSeed(seed: number, counts: { kinds: Set<string>; outcomes: Record<string, number>; cuts: Set<string>; refusals: Set<string> }) {
  const rng = mulberry32(seed);
  const mode = SEED_SCRIPTS[(seed - 1) % SEED_SCRIPTS.length]!;
  let servedFlag: "ok" | "not-covered" = "ok";
  let throwGet = false;
  let throwDecide = false;
  let nextOutcome: PermissionOutcome = { kind: "allow", decisionId: `dec-s${seed}-1`, strongTier: true };
  let failSetAttempt = -1;
  let setCalls = 0;
  let decSeq = 0;

  const h = createPermHarness({
    served: () => servedFlag === "ok" ? { served: true } : { served: false, reason: "not-covered" },
    decide: async () => {
      if (throwDecide) throw new Error("decide error");
      decSeq += 1;
      return "decisionId" in nextOutcome ? { ...nextOutcome, decisionId: `dec-s${seed}-${decSeq}` } : nextOutcome;
    },
    ledgerGetOverride: real => {
      if (throwGet) throw new Error("ledger unreadable");
      return real;
    },
    ledgerSetOverride: (real, id, entry) => {
      setCalls += 1;
      if (failSetAttempt === setCalls) throw new Error("SQLITE_BUSY");
      real(id, entry);
    },
  });

  try {
    let outcome: Scenario["outcome"] = "terminal";
    let required: Scenario["required"] = [{ kind: "perm.prior" }];
    const req = (suffix: string) => `req-s${seed}-${suffix}`;

    if (mode === "terminal-accept") {
      const id = req("acc");
      h.emitRequest(id);
      h.setAuthority(id, `auth-${seed}`);
      await h.service.handle({
        request: makeRequest(id),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async (_o, _d, _n, current) => { current?.(); return "delivered"; },
      });
      h.observe(id, `dec-s${seed}-1`);
      outcome = "terminal";
      required = [{ kind: "perm.commit1" }, { kind: "perm.send", where: { choice: "accept" } }, { kind: "perm.commit2", where: { ledger: "receipt" } }, { kind: "perm.unknown-cleared" }];
    } else if (mode === "terminal-reject") {
      const id = req("rej");
      nextOutcome = { kind: "reject", decisionId: "x", code: "unrelated", notice: "No." };
      h.emitRequest(id);
      h.setAuthority(id, `auth-${seed}`);
      await h.service.handle({
        request: makeRequest(id),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async (_o, _d, _n, current) => { current?.(); return "delivered"; },
      });
      h.observe(id, `dec-s${seed}-1`);
      outcome = "terminal";
      required = [{ kind: "perm.send", where: { choice: "reject" } }, { kind: "perm.commit2", where: { ledger: "receipt" } }];
    } else if (mode === "terminal-refused-stale") {
      const id = req("refstale");
      h.emitRequest(id);
      h.setAuthority(id, `auth-${seed}`);
      let checks = 0;
      await h.service.handle({
        request: makeRequest(id),
        check: async () => (++checks === 3 ? { ok: false, stale: true, reason: "gone" } : { ok: true, accept: 0, reject: 1 }),
        answer: async () => "refused",
      });
      outcome = "terminal";
      required = [{ kind: "perm.stale-recorded" }, { kind: "perm.commit2", where: { ledger: "refusal" } }];
    } else if (mode === "terminal-commit2-failed") {
      const id = req("c2fail");
      counts.cuts.add("commit2-failed");
      failSetAttempt = 2;
      h.emitRequest(id);
      h.setAuthority(id, `auth-${seed}`);
      let checks = 0;
      const target: PermissionInteractiveTarget = {
        request: makeRequest(id),
        check: async () => (++checks === 3 ? { ok: false, stale: false, reason: "busy" } : { ok: true, accept: 0, reject: 1 }),
        answer: async () => "refused",
      };
      await h.service.handle(target);
      h.advance(31_000);
      await h.service.handle(target);
      outcome = "terminal";
      required = [{ kind: "perm.commit2-failed" }, { kind: "perm.recovered" }];
    } else if (mode === "early-refusal-run") {
      const runCase = async (suffix: string, setup: () => void, live: LiveCheck = { ok: true, accept: 0, reject: 1 }, requestClass: "none" | InterruptClass = "none") => {
        servedFlag = "ok";
        throwGet = false;
        throwDecide = false;
        nextOutcome = { kind: "allow", decisionId: "x", strongTier: true };
        setup();
        const id = req(suffix);
        h.emitRequest(id, requestClass);
        h.setAuthority(id, `auth-${seed}`);
        await h.service.handle({ request: makeRequest(id), check: async () => live, answer: async () => "delivered" });
        h.observe(id);
      };
      await runCase("ns", () => { servedFlag = "not-covered"; });
      await runCase("lu", () => { throwGet = true; });
      await runCase("bs", () => {}, { ok: false, stale: true, reason: "gone" });
      await runCase("bn", () => {}, { ok: false, stale: false, reason: "control" });
      await runCase("df", () => { throwDecide = true; });
      await runCase("own", () => { nextOutcome = { kind: "owner", decisionId: "x", interruptClass: "credentials" }; }, { ok: true, accept: 0, reject: 1 }, "credentials");
      await runCase("hld", () => { nextOutcome = { kind: "held" }; });
      await runCase("und", () => { nextOutcome = { kind: "undeliverable", reason: "none" }; });
      outcome = "early-refusal";
      required = [{ kind: "perm.refused-before-intent" }];
    } else if (mode === "early-refusal-deliver") {
      const delCase = async (
        suffix: string,
        opts: { live2?: LiveCheck; revokeAtLive?: boolean; destructive?: boolean; strong?: boolean; missingOpt?: boolean },
      ) => {
        nextOutcome = { kind: "allow", decisionId: "x", strongTier: opts.strong !== false };
        const id = req(suffix);
        h.emitRequest(id, "none", Boolean(opts.destructive));
        h.setAuthority(id, `auth-${seed}-${suffix}-a`);
        let checks = 0;
        await h.service.handle({
          request: makeRequest(id, opts.destructive ? { destructive: { pattern: "rm" } } : {}),
          check: async () => {
            checks += 1;
            if (checks === 1) return { ok: true, accept: 0, reject: 1 };
            if (opts.revokeAtLive) h.setAuthority(id, `auth-${seed}-${suffix}-b`);
            if (opts.missingOpt) return { ok: true, reject: 1 };
            return opts.live2 ?? { ok: true, accept: 0, reject: 1 };
          },
          answer: async () => "delivered",
        });
      };
      await delCase("ls", { live2: { ok: false, stale: true, reason: "gone" } });
      await delCase("ln", { live2: { ok: false, stale: false, reason: "busy" } });
      await delCase("na", { revokeAtLive: true });
      await delCase("dl", { destructive: true, strong: false });
      await delCase("mo", { missingOpt: true });
      outcome = "early-refusal";
      required = [{ kind: "perm.refused-before-intent" }];
    } else if (mode === "early-refusal-commit1-failed") {
      const id = req("c1fail");
      const custom = createPermHarness({
        decide: async () => ({ kind: "allow", decisionId: `dec-c1-${seed}`, strongTier: false }),
        ledgerSetOverride: () => { throw new Error("SQLITE_BUSY"); },
      });
      try {
        custom.emitRequest(id);
        custom.setAuthority(id, `auth-${seed}`);
        await custom.service.handle({ request: makeRequest(id), check: async () => ({ ok: true, accept: 0, reject: 1 }), answer: async () => "delivered" });
        custom.observe(id, `dec-c1-${seed}`);
        for (const step of custom.sink.steps()) {
          if (step.source === "product") counts.kinds.add(step.kind);
        }
        assertPass(custom.sink.steps(), { name: `seed-${seed}`, machine: "permission-delivery", outcome: "early-refusal", required: [{ kind: "perm.commit1-failed" }] }, `seed ${seed}`);
        counts.outcomes["early-refusal"] = (counts.outcomes["early-refusal"] ?? 0) + 1;
        return;
      } finally { custom.close(); }
    } else if (mode === "crash-before-commit1") {
      const id = req("cb1");
      counts.cuts.add("before-commit1");
      h.emitRequest(id);
      h.setAuthority(id, `auth-${seed}`);
      let checks = 0;
      let answerCalls = 0;
      let cutReached!: () => void;
      const reached = new Promise<void>(resolve => { cutReached = resolve; });
      void h.service.handle({
        request: makeRequest(id),
        check: async () => {
          checks += 1;
          if (checks === 2) {
            cutReached();
            return new Promise<LiveCheck>(() => {});
          }
          return { ok: true, accept: 0, reject: 1 };
        },
        answer: async () => { answerCalls += 1; return "delivered"; },
      });
      await reached;
      assert.equal(answerCalls, 0);
      assert.deepEqual(h.readSqlState(id), { ledger: "none", journal: "none" });
      h.crashAndRestart("before-commit1");
      h.observe(id);
      await h.service.handle({
        request: makeRequest(id),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async (_o, _d, _n, current) => { answerCalls += 1; current?.(); return "delivered"; },
      });
      assert.equal(answerCalls, 1);
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "before-commit1" } }, { kind: "perm.send" }];
    } else if (mode === "crash-after-commit2") {
      const id = req("cac2");
      counts.cuts.add("after-commit2");
      h.emitRequest(id);
      h.setAuthority(id, `auth-${seed}`);
      await h.service.handle({
        request: makeRequest(id),
        check: async () => ({ ok: true, accept: 0, reject: 1 }),
        answer: async (_o, _d, _n, current) => { current?.(); return rng() < 0.5 ? "delivered" : "uncertain"; },
      });
      h.crashAndRestart("after-commit2");
      h.observe(id, `dec-s${seed}-1`);
      await h.service.handle({ request: makeRequest(id), check: async () => ({ ok: true, accept: 0, reject: 1 }), answer: async () => "delivered" });
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "after-commit2" } }, { kind: "perm.recovered" }];
    } else {
      const point = mode === "crash-after-commit1" ? "after-commit1" : mode === "crash-during-send" ? "during-send" : "after-answer";
      counts.cuts.add(point);
      const id = req(point);
      h.emitRequest(id);
      h.setAuthority(id, `auth-${seed}`);
      await runPermCrashCut(h, id, `dec-s${seed}-1`, point);
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point } }, { kind: "perm.recovered" }];
    }

    const steps = h.sink.steps();
    const result = checkTrace(steps, { name: `seed-${seed}`, machine: "permission-delivery", outcome, required });
    assert.equal(result.ok, true, `seed=${seed} mode=${mode} failed: ${JSON.stringify(result)}\n${h.sink.jsonl()}`);
    counts.outcomes[outcome] = (counts.outcomes[outcome] ?? 0) + 1;
    for (const step of steps) {
      if (step.source === "product") counts.kinds.add(step.kind);
      if (step.kind === "perm.refused-before-intent") counts.refusals.add(step.payload.reason as string);
    }
  } finally {
    h.close();
  }
}

test("seeded permission delivery conformance corpus passes with all coverage floors", async t => {
  const started = performance.now();
  const counts = {
    kinds: new Set<string>(),
    outcomes: {} as Record<string, number>,
    cuts: new Set<string>(),
    refusals: new Set<string>(),
  };
  for (const seed of SEEDS) {
    await runPermSeed(seed, counts);
  }
  t.diagnostic(`perm conformance corpus: ${SEEDS.length} seeds in ${((performance.now() - started) / 1000).toFixed(2)}s, kinds=${counts.kinds.size}, outcomes=${JSON.stringify(counts.outcomes)}, cuts=${counts.cuts.size}, refusals=${counts.refusals.size}`);
  if (!DEFAULT_CORPUS) return;

  const productKinds = Object.entries(PERMISSION_DELIVERY_VOCABULARY)
    .filter(([, spec]) => spec.source === "product")
    .map(([kind]) => kind);
  for (const kind of productKinds) {
    assert.ok(counts.kinds.has(kind), `CoverageBreach: product kind ${kind} never appeared in default corpus`);
  }
  for (const outcome of ["terminal", "early-refusal", "crash-cut"]) {
    assert.ok((counts.outcomes[outcome] ?? 0) >= 3, `CoverageBreach: outcome ${outcome} ran ${counts.outcomes[outcome] ?? 0} times (< 3)`);
  }
  for (const cut of ["before-commit1", "after-commit1", "during-send", "after-answer", "commit2-failed", "after-commit2"]) {
    assert.ok(counts.cuts.has(cut), `CoverageBreach: crash cut ${cut} never appeared`);
  }
  for (const reason of PERM_REFUSAL_REASONS) {
    if (reason === "not-wired" || reason === "not-ready" || reason === "audit-held") continue;
    assert.ok(counts.refusals.has(reason), `CoverageBreach: refusal reason ${reason} never appeared`);
  }
});
