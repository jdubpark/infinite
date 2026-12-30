import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkGitDeliveryTrace,
  checkPermissionDeliveryTrace,
  checkSpriteOwnershipTrace,
  checkTrace,
  type Scenario,
} from "../packages/host/src/conformance/check.js";
import {
  armSeam,
  formatTraceJsonl,
  MemoryTraceSink,
  NOOP_TRACER,
  parseTraceJsonl,
  traceHash,
  traceToken,
  type TraceStep,
} from "../packages/host/src/conformance/trace.js";
import { buildAllConformanceFixtures, renumber } from "./fixtures/conformance-builders.js";

const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "conformance");
const UPDATE_FIXTURES = process.env.CONFORMANCE_UPDATE === "1";

const FIXTURES = buildAllConformanceFixtures();
const PS1 = FIXTURES.find(item => item.name === "ps1")!;
const GS1 = FIXTURES.find(item => item.name === "gs1")!;
const SS1 = FIXTURES.find(item => item.name === "ss1")!;

test("NOOP_TRACER and armSeam disabled return a shared frozen zero-allocation guard", () => {
  assert.equal(NOOP_TRACER.enabled, false);
  assert.equal(Object.isFrozen(NOOP_TRACER), true);
  const g1 = armSeam(NOOP_TRACER, "permission-delivery", "req-1", "permission.handle");
  const g2 = armSeam(NOOP_TRACER, "git-delivery", "run-1", "git.delivery-launch");
  assert.equal(g1, g2);
  assert.equal(g1.tracer, NOOP_TRACER);
  g1.close();
});

test("traceToken preserves compliant strings, hashes spaces, and traceHash always pseudonymizes", () => {
  assert.equal(traceToken("boot-1:abc/2"), "boot-1:abc/2");
  const hashed = traceToken("Tue Dec 30 03:54:00 2026");
  assert.match(hashed, /^sha256:[0-9a-f]{32}$/);
  assert.equal(hashed, traceToken("Tue Dec 30 03:54:00 2026"));
  const bootUuid = "123e4567-e89b-12d3-a456-426614174000";
  const pseudo = traceHash(bootUuid);
  assert.match(pseudo, /^sha256:[0-9a-f]{32}$/);
  assert.notEqual(pseudo, bootUuid);
  assert.equal(pseudo, traceHash(bootUuid));
});

test("engine enforces scenario.forbidden rules on host steps and accepts deferred audit-held refusal traces", () => {
  const crashFixture = FIXTURES.find(item => item.name === "ps9")!;
  const forbiddenCrash = checkTrace(crashFixture.steps, {
    ...crashFixture.scenario,
    forbidden: [{ kind: "host.crash" }],
  });
  assert.equal(forbiddenCrash.ok, false);
  assert.equal(forbiddenCrash.failure.class, "ForbiddenTransition");

  const sink = new MemoryTraceSink();
  sink.harness("permission-delivery", "req-audit", "perm.request", { requestClass: "none", destructive: false });
  sink.harness("permission-delivery", "req-audit", "perm.authority", { authorityHash: "auth-1" });
  sink.record("permission-delivery", "req-audit", "perm.prior", { state: "none", unknown: false });
  sink.record("permission-delivery", "req-audit", "perm.check", { phase: "before", ok: true, stale: false });
  sink.record("permission-delivery", "req-audit", "perm.decision", { decisionId: "dec-audit", outcome: "allow", authorityHash: "auth-1", strongTier: true, interruptClass: null });
  sink.record("permission-delivery", "req-audit", "perm.check", { phase: "live", ok: true, stale: false });
  sink.record("permission-delivery", "req-audit", "perm.applicable", { decisionId: "dec-audit", authorityHash: "auth-1", applicable: true, site: "gate" });
  sink.record("permission-delivery", "req-audit", "perm.refused-before-intent", { decisionId: "dec-audit", kind: "none", reason: "audit-held" });
  const auditRes = checkPermissionDeliveryTrace(sink.steps(), {
    name: "audit-held-fixture",
    outcome: "early-refusal",
    required: [{ kind: "perm.refused-before-intent", where: { reason: "audit-held", kind: "none" } }],
  });
  assert.equal(auditRes.ok, true, JSON.stringify(auditRes));
});

test("domain convenience wrappers match checkTrace on passing traces", () => {
  const { machine: _pm, ...pScenario } = PS1.scenario;
  const { machine: _gm, ...gScenario } = GS1.scenario;
  const { machine: _sm, ...sScenario } = SS1.scenario;
  assert.equal(checkPermissionDeliveryTrace(PS1.steps, pScenario).ok, true);
  assert.equal(checkGitDeliveryTrace(GS1.steps, gScenario).ok, true);
  assert.equal(checkSpriteOwnershipTrace(SS1.steps, sScenario).ok, true);
});

test("E1: empty trace fails with CoverageBreach", () => {
  const res = checkTrace([], PS1.scenario);
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "CoverageBreach");
});

test("E2: scenario with empty required list fails with CoverageBreach", () => {
  const scenario: Scenario = { ...PS1.scenario, required: [] };
  const res = checkTrace(PS1.steps, scenario);
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "CoverageBreach");
});

test("E3: deleting a middle step while keeping later seq values fails with CoverageBreach", () => {
  const gapped = [...PS1.steps.slice(0, 4), ...PS1.steps.slice(5)];
  const res = checkTrace(gapped, PS1.scenario);
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "CoverageBreach");
  assert.equal(res.failure.rule, "seq");
});

test("E4: armed seam that emits nothing records impl.silent and fails with CoverageBreach", () => {
  const sink = new MemoryTraceSink();
  const seam = armSeam(sink, "permission-delivery", "req-e4", "permission.handle");
  seam.close();
  const res = checkTrace(sink.steps(), {
    name: "E4",
    machine: "permission-delivery",
    outcome: "early-refusal",
    required: [{ kind: "perm.refused-before-intent" }],
  });
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "CoverageBreach");
  assert.equal(res.failure.rule, "impl.silent");
});

test("E5: payload string containing a space records trace.invalid and fails with CoverageBreach", () => {
  const sink = new MemoryTraceSink();
  sink.record("permission-delivery", "req-e5", "perm.commit1-failed", { decisionId: "has a space" });
  assert.equal(sink.steps()[0]?.kind, "trace.invalid");
  const res = checkTrace(sink.steps(), {
    name: "E5",
    machine: "permission-delivery",
    outcome: "early-refusal",
    required: [{ kind: "perm.commit1-failed" }],
  });
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "CoverageBreach");
  assert.equal(res.failure.rule, "trace.invalid");
});

test("E6: schemaVersion 2 on one step fails with IllegalTransition", () => {
  const mutated = PS1.steps.map((step, idx) => idx === 0 ? ({ ...step, schemaVersion: 2 } as unknown as TraceStep) : step);
  const res = checkTrace(mutated, PS1.scenario);
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "IllegalTransition");
});

test("E7: undeclared payload key fails with IllegalTransition", () => {
  const mutated = PS1.steps.map((step, idx) => idx === 2 ? { ...step, payload: { ...step.payload, extraKey: true } } : step);
  const res = checkTrace(mutated, PS1.scenario);
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "IllegalTransition");
});

test("E8: perm.observed with source product fails with IllegalTransition", () => {
  const mutated = PS1.steps.map(step => step.kind === "perm.observed" ? { ...step, source: "product" as const } : step);
  const res = checkTrace(mutated, PS1.scenario);
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "IllegalTransition");
});

test("E9: removing the final step of a terminal trace with no host.crash fails with MissingObservation", () => {
  const truncated = PS1.steps.filter(step => step.kind !== "perm.observed").slice(0, -1);
  const scenario: Scenario = {
    name: "E9",
    machine: "permission-delivery",
    outcome: "terminal",
    required: [{ kind: "perm.commit2" }],
  };
  const res = checkTrace(truncated, scenario);
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "MissingObservation");
  assert.equal(res.failure.rule, "outcome");
});

test("E10: removing one required kind and renumbering seq fails with MissingObservation", () => {
  const withoutAnswerApplicable = renumber(PS1.steps.filter(step => !(step.kind === "perm.applicable" && step.payload.site === "answer")));
  const scenario: Scenario = {
    ...PS1.scenario,
    required: [...PS1.scenario.required, { kind: "perm.applicable", where: { site: "answer" } }],
  };
  const res = checkTrace(withoutAnswerApplicable, scenario);
  assert.equal(res.ok, false);
  assert.equal(res.failure.class, "MissingObservation");
  assert.equal(res.failure.rule, "required");
});

test("committed JSONL fixtures match typed builders byte-for-byte and replay with expected verdicts", () => {
  if (UPDATE_FIXTURES) mkdirSync(FIXTURE_DIR, { recursive: true });
  for (const fixture of FIXTURES) {
    const filePath = join(FIXTURE_DIR, `${fixture.name}.jsonl`);
    const rebuilt = formatTraceJsonl(fixture.steps);
    if (UPDATE_FIXTURES) {
      writeFileSync(filePath, rebuilt, "utf8");
    }
    assert.equal(existsSync(filePath), true, `missing committed fixture ${filePath}; rerun with CONFORMANCE_UPDATE=1`);
    const committed = readFileSync(filePath, "utf8");
    assert.equal(committed, rebuilt, `fixture ${fixture.name}.jsonl drifted from typed builder; rerun with CONFORMANCE_UPDATE=1`);
    const parsed = parseTraceJsonl(committed);
    const result = checkTrace(parsed, fixture.scenario);
    if (fixture.expected.ok) {
      assert.equal(result.ok, true, `${fixture.name} should pass, got ${JSON.stringify(result)}`);
    } else {
      assert.equal(result.ok, false, `${fixture.name} should fail with ${fixture.expected.class} ${fixture.expected.rule}`);
      assert.equal(result.failure.class, fixture.expected.class, `${fixture.name} class mismatch: ${JSON.stringify(result.failure)}`);
      assert.equal(result.failure.rule, fixture.expected.rule, `${fixture.name} rule mismatch: ${JSON.stringify(result.failure)}`);
    }
  }
});
