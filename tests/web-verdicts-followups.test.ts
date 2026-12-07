import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OwnerOutcome } from "../apps/web/src/goals";
import { EvaluatorOverlapNotice } from "../apps/web/src/teams";
import { monitorMembers } from "../apps/web/src/team-monitor";

(globalThis as { React?: unknown }).React = React;

const noop = () => undefined;
const outcome = (props: { provisional: boolean; inactive?: boolean; viewer?: boolean; reason?: string }) =>
  renderToStaticMarkup(createElement(OwnerOutcome, { inactive: false, viewer: false, disabled: false, submit: noop, ...props }));

test("the outcome form stays below the provisional verdict panel", () => {
  const html = outcome({ provisional: true, reason: "Record your assessment." });
  const panel = html.indexOf("aria-label=\"Your assessment\"");
  const form = html.indexOf("<summary>Record your assessment</summary>");
  assert.ok(panel >= 0, "The provisional panel renders");
  assert.ok(form > panel, "The ordinary outcome form follows the provisional panel");
  assert.ok(html.includes(">Achieved<"));
  assert.ok(html.includes("Not achieved, continue"));
  assert.ok(html.includes("<option value=\"inconclusive\""), "Inconclusive stays reachable through the outcome form");
});

test("a running goal shows the wait note and a stopped goal shows only the outcome form", () => {
  const running = outcome({ provisional: false });
  assert.ok(running.includes("Let the goal finish"));
  assert.ok(!running.includes("Record your assessment"));
  const stopped = outcome({ provisional: false, inactive: true });
  assert.ok(stopped.includes("<summary>Record your assessment</summary>"));
  assert.ok(!stopped.includes("Not achieved, continue"));
});

test("a viewer sees the provisional reason and no form", () => {
  const html = outcome({ provisional: true, viewer: true, reason: "The agent assessment is met." });
  assert.ok(html.includes("The agent assessment is met."));
  assert.ok(!html.includes("<form") && !html.includes("<button"));
  assert.equal(outcome({ provisional: false, viewer: true, inactive: true }), "");
});

test("the lineup warning names every overlapping evaluator profile", () => {
  assert.equal(renderToStaticMarkup(createElement(EvaluatorOverlapNotice, {})), "");
  assert.equal(renderToStaticMarkup(createElement(EvaluatorOverlapNotice, { ids: [] })), "");
  const one = renderToStaticMarkup(createElement(EvaluatorOverlapNotice, { ids: ["codex-evaluator"] }));
  assert.ok(one.includes("The evaluator profile codex-evaluator uses a model that an implementer or an escalation also uses."));
  const two = renderToStaticMarkup(createElement(EvaluatorOverlapNotice, { ids: ["a", "b"] }));
  assert.ok(two.includes("The evaluator profiles a, b use models"));
});

test("intent checker and evaluator members rank between the coordinator and delivery", () => {
  const member = (memberId: string, role: string) => ({ memberId, sessionId: `s-${memberId}`, role, revision: 1, title: memberId, status: "running" });
  const order = monitorMembers([member("d", "delivery"), member("e", "evaluator"), member("r", "reviewer"), member("i", "intent-checker"), member("p", "project-manager"), member("j", "judge")], 1)
    .map(item => item.role);
  assert.deepEqual(order, ["project-manager", "intent-checker", "reviewer", "evaluator", "judge", "delivery"]);
});

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || chromium.executablePath();
const skipBrowser = existsSync(executablePath) ? false : "Chromium for Playwright is not installed";
const harness = fileURLToPath(new URL("./web-verdicts-followups-harness.tsx", import.meta.url));
const ORIGIN = "http://127.0.0.1/verdicts";
type Sent = { path: string; body?: { result?: string; verdictId?: string; summary?: string; evidence?: string; continue?: boolean } };

describe("verdict pages in a browser", { skip: skipBrowser }, () => {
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
    await page.waitForSelector(".verdict-harness");
    const sent = () => page.evaluate(() => (window as unknown as { __verdictTest: { requests: Sent[] } }).__verdictTest.requests);
    return { page, errors, sent };
  }

  test("the goal page keeps the outcome form visible below the provisional verdict panel", async () => {
    const { page, errors, sent } = await open("provisional");
    try {
      const panel = page.getByRole("group", { name: "Your assessment" });
      await panel.waitFor();
      const summary = page.locator("details.goal-outcome-form > summary", { hasText: "Record your assessment" });
      assert.equal(await summary.isVisible(), true, "The ordinary outcome form is visible");
      const panelBox = (await panel.boundingBox())!, summaryBox = (await summary.boundingBox())!;
      assert.ok(summaryBox.y >= panelBox.y + panelBox.height, "The outcome form sits below the provisional panel");
      assert.equal(await panel.getByRole("button", { name: "Achieved", exact: true }).isVisible(), true);
      assert.equal(await panel.getByRole("button", { name: "Not achieved, continue" }).isVisible(), true);
      await summary.click();
      await page.fill("#goal-outcome-summary", "Not sure yet.");
      await page.fill("#goal-outcome-evidence", "The bench was not run on a cold device.");
      await page.getByRole("button", { name: "Record assessment" }).click();
      await page.getByText("Your outcome assessment recorded. Revision 5.").waitFor();
      const post = (await sent()).find(item => item.path === "/goals/goal-1/outcome");
      assert.deepEqual(post?.body && { result: post.body.result, verdictId: post.body.verdictId, continue: post.body.continue }, { result: "inconclusive", verdictId: "11111111-1111-4111-8111-111111111111", continue: undefined });
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  for (const scenario of ["goal-create", "team-create"]) test(`the ${scenario} form shows the evaluator overlap warning`, async () => {
    const { page, errors } = await open(scenario);
    try {
      const warning = page.getByRole("note").filter({ hasText: "The evaluator profile codex-evaluator uses a model" });
      await warning.waitFor();
      assert.equal(await warning.isVisible(), true);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});
