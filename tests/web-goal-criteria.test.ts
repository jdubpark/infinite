import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { ApiError } from "../apps/web/src/api";
import { CriteriaList } from "../apps/web/src/goal-criteria";
import { PROMOTION_REQUIRED, commandDigest, commandKey, correctionOps, creationCriteria, criterionInput, draftOf, draftOfInput, editOp, emptyDraft, objectiveRefusal, type CriterionDraft, type GoalRecordView, type RecordCriterion } from "../apps/web/src/goal-criteria-model";
import { commandDigest as hostCommandDigest } from "../packages/host/src/objective-input";

(globalThis as { React?: unknown }).React = React;

const checks = [{ command: "npm", args: ["test"] }, { command: "npm", args: ["run", "bench"] }];
const metric = (overrides: Partial<CriterionDraft> = {}): CriterionDraft => ({ ...emptyDraft("metric"), statement: "Cold start stays under 900 ms", check: commandKey(checks[1]), metricName: "cold_start_ms", target: "900", unit: "ms", pins: "bench/cold.ts\n", ...overrides });
const c1: RecordCriterion = { id: "c1", origin: "owner", statement: "The bench stays fast.", check: { kind: "artifact", path: "reports/bench.json" }, producer: "host", threshold: { kind: "pass" },
  pinned: [{ path: "bench/cold.ts", blob: "a".repeat(40), mode: "100644" }], state: "active" };
const c0: RecordCriterion = { id: "c0", origin: "owner", statement: "Owner text", check: { kind: "judgement", item: "owner-text" }, producer: "evaluator", threshold: { kind: "pass" }, state: "active" };

test("a metric draft becomes the host's criterion input with a bound and pins", () => {
  assert.deepEqual(criterionInput(metric(), checks), { value: { statement: "Cold start stays under 900 ms", check: { kind: "metric", run: { command: "npm", args: ["run", "bench"] }, name: "cold_start_ms" }, threshold: { kind: "bound", atMost: 900, unit: "ms" }, pins: ["bench/cold.ts"] } });
  assert.deepEqual(criterionInput(metric({ direction: "at-least", unit: "" }), checks).value?.threshold, { kind: "bound", atLeast: 900 });
  assert.deepEqual(criterionInput({ ...emptyDraft("artifact"), statement: "Report lists passes", artifactPath: "out/r.json", artifactCount: "/passed", countMin: "3" }, checks).value, { statement: "Report lists passes", check: { kind: "artifact", path: "out/r.json", count: "/passed" }, threshold: { kind: "count", min: 3 } });
  assert.deepEqual(criterionInput({ ...emptyDraft("judgement"), statement: "Users see the new menu" }, checks).value?.check, { kind: "judgement", item: "owner-text" });
  assert.deepEqual(criterionInput({ ...emptyDraft("judgement"), statement: "Uses TDD", rubric: "method-applied" }, checks).value?.check, { kind: "judgement", item: "method-applied" });
  assert.deepEqual(criterionInput(metric({ direction: "between", low: "100" }), checks).value?.threshold, { kind: "bound", atLeast: 100, atMost: 900, unit: "ms" });
  assert.match(criterionInput(metric({ direction: "between", low: "1000" }), checks).error ?? "", /lower end/);
});

test("drafts the host would refuse get a plain reason before sending", () => {
  assert.match(criterionInput(metric({ pins: "" }), checks).error ?? "", /at least one pinned file/);
  assert.match(criterionInput(metric({ pins: "." }), checks).error ?? "", /cannot be pinned/);
  assert.match(criterionInput(metric({ pins: "bench/" }), checks).error ?? "", /cannot be pinned/);
  assert.match(criterionInput(metric({ pins: "a.ts\na.ts" }), checks).error ?? "", /once/);
  assert.match(criterionInput(metric({ pins: Array.from({ length: 9 }, (_, i) => `f${i}.ts`).join("\n") }), checks).error ?? "", /at most 8/);
  assert.match(criterionInput(metric({ metricName: "Cold Start" }), checks).error ?? "", /Name the metric/);
  assert.match(criterionInput(metric({ target: "" }), checks).error ?? "", /target number/);
  assert.match(criterionInput(metric({ check: "" }), []).error ?? "", /no configured checks/);
  assert.match(criterionInput({ ...emptyDraft(), statement: "x".repeat(1001) }, checks).error ?? "", /1,000 bytes/);
});

test("starting a goal sends promote only with a metric or pin, and only when the owner ticks it", () => {
  assert.deepEqual(creationCriteria([metric()], checks, false), { error: PROMOTION_REQUIRED });
  const promoted = creationCriteria([metric()], checks, true).value!;
  assert.equal(promoted.promote, true);
  assert.equal(promoted.criteria?.length, 1);
  assert.deepEqual(creationCriteria([{ ...emptyDraft(), statement: "Menu is clear" }], checks, true).value, { criteria: [{ statement: "Menu is clear", check: { kind: "judgement", item: "owner-text" }, threshold: { kind: "pass" } }] });
  assert.deepEqual(creationCriteria([], checks, false).value, {});
  assert.match(creationCriteria(Array.from({ length: 8 }, () => metric()), checks, true).error ?? "", /at most 7/);  for (const draft of [metric({ direction: "between", low: "100" }), { ...emptyDraft("artifact"), statement: "R", artifactPath: "out/r.json", artifactCount: "/n", countMax: "4" }, { ...emptyDraft("command"), statement: "Tests pass", check: commandKey(checks[0]), pins: "a b \n" }]) {
    const input = criterionInput(draft, checks).value!;
    assert.deepEqual(criterionInput(draftOfInput(input), checks).value, input);
  }
});

test("an edit sends only the changed fields, and an empty pin list clears pins", () => {
  assert.deepEqual(editOp(c1, { ...draftOf(c1), pins: "" }, checks).value, { op: "criterion.edit", id: "c1", pins: [] });
  assert.deepEqual(editOp(c1, { ...draftOf(c1), repin: true }, checks).value, { op: "criterion.edit", id: "c1", pins: ["bench/cold.ts"] });
  assert.deepEqual(editOp(c1, { ...draftOf(c1), statement: "Bench", repin: false }, checks).value, { op: "criterion.edit", id: "c1", statement: "Bench" });
  assert.deepEqual(editOp(c1, { ...draftOf(c1), statement: "Bench is fast" }, checks).value, { op: "criterion.edit", id: "c1", statement: "Bench is fast" });
  assert.match(editOp(c1, draftOf(c1), checks).error ?? "", /Change at least one field/);
  const m: RecordCriterion = { id: "c2", origin: "owner", statement: "Fast", check: { kind: "metric", command: "f".repeat(64), name: "cold_ms" }, producer: "host", threshold: { kind: "bound", atMost: 900 }, pinned: c1.pinned, state: "active" };
  assert.deepEqual(editOp(m, { ...draftOf(m), target: "800" }, checks).value, { op: "criterion.edit", id: "c2", threshold: { kind: "bound", atMost: 800 } });
  assert.match(editOp(m, { ...draftOf(m), pins: "" }, checks).error ?? "", /at least one pinned file/);
  assert.match(editOp(m, { ...draftOf(m), metricName: "warm_ms" }, checks).error ?? "", /Choose the check/);
});

test("an edit never weakens a stored threshold or re-sends an unchanged check", async () => {
  const digest = await commandDigest(checks[1]), digests = new Map([[commandKey(checks[0]), await commandDigest(checks[0])], [commandKey(checks[1]), digest]]);
  const range: RecordCriterion = { id: "c2", origin: "owner", statement: "Fast", check: { kind: "metric", command: digest, name: "cold_ms" }, producer: "host", threshold: { kind: "bound", atLeast: 100, atMost: 900, unit: "ms" }, pinned: c1.pinned, state: "active" };
  const draft = draftOf(range, digests);
  assert.equal(draft.check, commandKey(checks[1]));
  assert.deepEqual(editOp(range, { ...draft, statement: "Faster" }, checks, digests).value, { op: "criterion.edit", id: "c2", statement: "Faster" });
  assert.deepEqual(editOp(range, { ...draft, check: commandKey(checks[0]) }, checks, digests).value?.check, { kind: "metric", run: checks[0], name: "cold_ms" });
  assert.match(editOp(range, { ...draft, statement: "Faster" }, checks, new Map()).error ?? "", /still being matched/);
  const counted: RecordCriterion = { ...c1, check: { kind: "artifact", path: "out/r.json", count: "/n" }, threshold: { kind: "count", max: 5 } };
  assert.deepEqual(editOp(counted, { ...draftOf(counted), statement: "Few failures" }, checks).value, { op: "criterion.edit", id: "c1", statement: "Few failures" });
  const receipt: RecordCriterion = { ...c1, check: { kind: "receipt", receipt: "merged" } };
  assert.deepEqual(editOp(receipt, { ...draftOf(receipt), statement: "Merged soon", pins: "" }, checks).value, { op: "criterion.edit", id: "c1", statement: "Merged soon", pins: [] });
  const spaced: RecordCriterion = { ...c1, pinned: [{ path: "docs/a b ", blob: "a".repeat(40), mode: "100644" }] };
  assert.match(editOp(spaced, draftOf(spaced), checks).error ?? "", /Change at least one field/);
});

test("a version 1 record needs schema.promote in the same correction as its first pin", () => {
  const add = { op: "criterion.add" as const, criterion: criterionInput(metric(), checks).value! };
  assert.deepEqual(correctionOps(1, [add], false), { error: PROMOTION_REQUIRED });
  assert.deepEqual(correctionOps(1, [add], true).value, [{ op: "schema.promote", to: 2 }, add]);
  assert.deepEqual(correctionOps(2, [add], true).value, [add]);
  assert.deepEqual(correctionOps(1, [{ op: "criterion.edit", id: "c1", pins: [] }], true).value, [{ op: "criterion.edit", id: "c1", pins: [] }]);
});

test("host refusals read as plain actions, and unknown ones keep the host's words", () => {
  assert.match(objectiveRefusal(new ApiError("x", 409, "objective-pins-unavailable")), /local folder cannot pin files/);
  assert.match(objectiveRefusal(new ApiError("x", 409, "objective-pin-unresolved")), /could not read a pinned path as a regular file/);
  assert.match(objectiveRefusal(new ApiError("x", 409, "objective-promotion-unneeded")), /Untick/);
  assert.match(objectiveRefusal(new ApiError("x", 409, "objective-version-stale")), /send your change again/);
  assert.equal(objectiveRefusal(new ApiError("Host words.", 409, "objective-record-newer")), "Host words.");
});

test("the browser command digest matches the host's, so stored checks show their command", async () => {
  for (const run of checks) assert.equal(await commandDigest(run), hostCommandDigest(run));
});

test("the criteria list shows c0 without actions and keeps retired criteria apart", () => {
  const view: GoalRecordView = { version: 2, latestVersion: 2, rebuilt: false, record: { schemaVersion: 2, criteria: [c0, c1, { ...c1, id: "c3", state: "retired", pinned: undefined }] } };
  const render = (canEdit: boolean) => renderToStaticMarkup(createElement(CriteriaList, { view, labels: new Map(), canEdit, busy: false, onEdit: () => undefined, onRetire: () => undefined }));
  const html = render(true);
  assert.equal((html.match(/>Retire</g) ?? []).length, 1);
  assert.equal((html.match(/>Edit</g) ?? []).length, 1);
  assert.ok(html.includes("Retired criteria · 1"));
  assert.ok(html.includes("<code>bench/cold.ts</code>"));
  assert.ok(html.includes("Judged by the evaluator against the owner’s text"));
  assert.ok(!/>Retire<|>Edit</.test(render(false)));
});

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || chromium.executablePath();
const skipBrowser = existsSync(executablePath) ? false : "Chromium for Playwright is not installed";
const harness = fileURLToPath(new URL("./web-goal-criteria-harness.tsx", import.meta.url));
const ORIGIN = "http://127.0.0.1/goal-criteria";
type Sent = { path: string; body?: { ops?: unknown[]; version?: number; criteria?: unknown[]; promote?: boolean } };

describe("owner criteria inputs in a browser", { skip: skipBrowser }, () => {
  let browser: Browser;
  let script = "", styles = "";
  before(async () => {
    const bundle = await build({ entryPoints: [harness], bundle: true, write: false, outdir: "out", format: "iife", jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' } });
    script = bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text;
    styles = bundle.outputFiles.find(file => file.path.endsWith(".css"))?.text ?? "";
    browser = await chromium.launch({ executablePath });
  });
  after(() => browser?.close());

  async function open(scenario: string): Promise<{ page: Page; errors: string[]; sent: () => Promise<Sent[]> }> {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route(`${ORIGIN}*`, route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html><head><link rel="icon" href="data:,"></head><body><div id="root"></div></body></html>' }));
    await page.goto(`${ORIGIN}?scenario=${scenario}`);
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: script });
    await page.waitForSelector(".goal-detail");
    const sent = () => page.evaluate(() => (window as unknown as { __criteriaTest: { requests: Sent[] } }).__criteriaTest.requests);
    return { page, errors, sent };
  }
  const posts = (all: Sent[], path = "/goals/goal-1/record") => all.filter(item => item.path === path && item.body !== undefined);

  test("adding a metric to a version 1 record asks for the upgrade, then sends it with the criterion", async () => {
    const { page, errors, sent } = await open("record");
    try {
      await page.getByRole("button", { name: "Add a criterion" }).click();
      await page.selectOption("#goal-record-criterion-kind", "metric");
      await page.fill("#goal-record-criterion-statement", "Cold start stays under 900 ms");
      await page.selectOption("#goal-record-criterion-check", { label: "npm run bench" });
      await page.fill("#goal-record-criterion-metric", "cold_start_ms");
      await page.fill("#goal-record-criterion-target", "900");
      await page.fill("#goal-record-criterion-pins", "bench/cold.ts");
      await page.getByRole("button", { name: "Add criterion" }).click();
      assert.match(await page.getByRole("alert").textContent() ?? "", /Upgrade the record/);
      assert.equal(posts(await sent()).length, 0);
      await page.check("#goal-record-promote");
      await page.getByRole("button", { name: "Add criterion" }).click();
      await page.getByText("Criterion added. Record version 4.").waitFor();
      const [post] = posts(await sent());
      assert.equal(post.body?.version, 3);
      assert.deepEqual(post.body?.ops, [{ op: "schema.promote", to: 2 }, { op: "criterion.add", criterion: { statement: "Cold start stays under 900 ms", check: { kind: "metric", run: { command: "npm", args: ["run", "bench"] }, name: "cold_start_ms" }, threshold: { kind: "bound", atMost: 900 }, pins: ["bench/cold.ts"] } }]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("editing clears pins with an empty list, and retiring sends one retire op", async () => {
    const { page, errors, sent } = await open("v2");
    try {
      await page.getByRole("button", { name: "Edit" }).click();
      await page.fill("#goal-record-criterion-pins", "");
      await page.getByRole("button", { name: "Save changes" }).click();
      await page.getByText("Criterion c1 updated.", { exact: false }).waitFor();
      page.once("dialog", dialog => void dialog.accept());
      await page.getByRole("button", { name: "Retire" }).click();
      await page.getByText("Criterion c1 retired.", { exact: false }).waitFor();
      assert.deepEqual(posts(await sent()).map(item => item.body?.ops), [[{ op: "criterion.edit", id: "c1", pins: [] }], [{ op: "criterion.retire", id: "c1" }]]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("re-pinning sends the same paths, and discarding a lost correction closes the editor and reloads", async () => {
    const { page, errors, sent } = await open("v2");
    try {
      await page.getByRole("button", { name: "Edit" }).click();
      await page.check("#goal-record-criterion-repin");
      await page.getByRole("button", { name: "Save changes" }).click();
      await page.getByText("Criterion c1 updated.", { exact: false }).waitFor();
      assert.deepEqual(posts(await sent()).map(item => item.body?.ops), [[{ op: "criterion.edit", id: "c1", pins: ["bench/cold.ts"] }]]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
    const lost = await open("lost");
    try {
      await lost.page.getByRole("button", { name: "Edit" }).click();
      await lost.page.fill("#goal-record-criterion-statement", "Bench is fast");
      await lost.page.getByRole("button", { name: "Save changes" }).click();
      await lost.page.getByRole("button", { name: "Discard and reload" }).click();
      await lost.page.getByRole("button", { name: "Add a criterion" }).waitFor();
      assert.equal(await lost.page.locator(".goal-criterion-editor").count(), 0);
      assert.equal(await lost.page.getByRole("button", { name: "Retry same request" }).count(), 0);
      assert.equal((await lost.sent()).filter(item => item.body === undefined).length, 2);
      assert.deepEqual(lost.errors, []);
    } finally { await lost.page.close(); }
  });

  test("a stale edit closes the editor and reloads instead of overwriting the newer record", async () => {
    const { page, errors, sent } = await open("stale");
    try {
      await page.getByRole("button", { name: "Edit" }).click();
      await page.fill("#goal-record-criterion-statement", "Bench is fast");
      await page.getByRole("button", { name: "Save changes" }).click();
      await page.getByRole("alert").filter({ hasText: /changed after you opened them/ }).waitFor();
      assert.equal(await page.locator(".goal-criterion-editor").count(), 0);
      assert.deepEqual(posts(await sent()).map(item => item.body?.version), [3]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a stale record or a laptop workspace refusal reads as a plain next step", async () => {
    for (const [scenario, pattern] of [["stale", /changed after you opened them/], ["laptop", /local folder cannot pin files/]] as const) {
      const { page, errors, sent } = await open(scenario);
      try {
        await page.getByRole("button", { name: "Add a criterion" }).click();
        await page.fill("#goal-record-criterion-statement", "Menu is clear");
        if (scenario === "laptop") { await page.fill("#goal-record-criterion-pins", "docs/menu.md"); await page.check("#goal-record-promote"); }
        await page.getByRole("button", { name: "Add criterion" }).click();
        await page.getByRole("alert").filter({ hasText: pattern }).waitFor();
        const reads = (await sent()).filter(item => item.body === undefined).length;
        assert.equal(reads, scenario === "stale" ? 2 : 1);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    }
  });

  test("starting a goal sends its criteria with promote, and a prompts-off refusal says what to turn on", async () => {
    for (const scenario of ["create", "create-off"]) {
      const { page, errors, sent } = await open(scenario);
      try {
        await page.fill("#goal-objective", "Cold start feels instant.");
        await page.fill("#goal-success", "The cold start bench stays fast.");
        await page.getByRole("button", { name: "Add a criterion" }).click();
        await page.selectOption("#goal-criterion-0-kind", "metric");
        await page.fill("#goal-criterion-0-statement", "Cold start under 900 ms");
        await page.selectOption("#goal-criterion-0-check", { label: "npm run bench" });
        await page.fill("#goal-criterion-0-metric", "cold_start_ms");
        await page.fill("#goal-criterion-0-target", "900");
        await page.fill("#goal-criterion-0-pins", "bench/cold.ts");
        await page.getByRole("button", { name: "Start goal" }).click();
        assert.match(await page.getByRole("alert").textContent() ?? "", /Upgrade the record/);
        assert.equal(posts(await sent(), "/goals").length, 0);
        await page.check("#goal-criteria-promote");
        await page.getByRole("button", { name: "Start goal" }).click();
        if (scenario === "create-off") await page.getByText(/Objective criteria are off for this workspace/).waitFor();
        else await page.getByText("Goal started.").waitFor();
        const [post] = posts(await sent(), "/goals");
        assert.equal(post.body?.promote, true);
        assert.deepEqual(post.body?.criteria, [{ statement: "Cold start under 900 ms", check: { kind: "metric", run: { command: "npm", args: ["run", "bench"] }, name: "cold_start_ms" }, threshold: { kind: "bound", atMost: 900 }, pins: ["bench/cold.ts"] }]);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    }
  });
});
