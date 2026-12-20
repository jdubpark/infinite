import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || chromium.executablePath();
const harness = fileURLToPath(new URL("./fixtures/web-task-rating-harness.tsx", import.meta.url));
const ORIGIN = "http://127.0.0.1";
const STALE = "This task changed. Refresh before rating.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Call = { path: string; body: Record<string, unknown> };
type Mode = "ok" | "stale" | "mission" | "fail" | "hold";
type Control = { calls: Call[]; mode: Mode; setRevision: (revision: number | undefined) => void; release: () => void };
declare global { interface Window { __ratingTest: Control } }

describe("web task rating", () => {
  let browser: Browser;
  let script: string;
  before(async () => {
    script = (await build({ entryPoints: [harness], bundle: true, write: false, format: "iife", jsx: "automatic", logLevel: "silent",
      loader: { ".css": "empty" }, define: { "process.env.NODE_ENV": '"production"' } })).outputFiles[0].text;
    browser = await chromium.launch({ executablePath });
  });
  after(() => browser?.close());

  async function open(query: string): Promise<Page> {
    const page = await browser.newPage();
    await page.route(`${ORIGIN}/view*`, route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html><head><link rel="icon" href="data:,"></head><body><div id="root"></div></body></html>' }));
    await page.goto(`${ORIGIN}/view?${query}`);
    await page.addScriptTag({ content: script });
    return page;
  }
  const mode = (page: Page, value: Mode) => page.evaluate(value => { window.__ratingTest.mode = value; }, value);
  const calls = (page: Page) => page.evaluate(() => window.__ratingTest.calls);
  const rerender = (page: Page, revision: number | undefined) => page.evaluate(value => { window.__ratingTest.setRevision(value); }, revision);
  const star = (page: Page, score: number) => page.getByRole("radio", { name: `${score} of 5` });
  const alert = (page: Page) => page.getByRole("alert");
  const settle = (page: Page) => page.waitForTimeout(300);

  test("a team row sends the displayed revision with the request ID and score", async () => {
    const page = await open("scenario=team&revision=2");
    try {
      await star(page, 4).click();
      await page.getByText(/^4\/5/).waitFor({ timeout: 4000 });
      const sent = await calls(page);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].path, "/teams/team-1/tasks/build/rating");
      assert.deepEqual(Object.keys(sent[0].body).sort(), ["expectedRevision", "requestId", "score"]);
      assert.match(String(sent[0].body.requestId), UUID);
      assert.equal(sent[0].body.score, 4);
      assert.equal(sent[0].body.expectedRevision, 2);
    } finally {
      await page.close();
    }
  });

  test("a stale-task answer shows the refresh message and a replaced task rates against its new revision", async () => {
    const page = await open("scenario=team&revision=2");
    try {
      await mode(page, "stale");
      await star(page, 4).click();
      await alert(page).waitFor({ timeout: 4000 });
      assert.equal(await alert(page).textContent(), STALE);
      assert.equal(await page.getByText(/^4\/5/).count(), 0);
      const first = (await calls(page))[0];

      await rerender(page, 3);
      await alert(page).waitFor({ state: "detached", timeout: 4000 });
      await mode(page, "ok");
      await star(page, 4).click();
      await page.getByText(/^4\/5/).waitFor({ timeout: 4000 });
      const sent = await calls(page);
      assert.equal(sent.length, 2);
      assert.equal(sent[1].body.expectedRevision, 3);
      assert.notEqual(sent[1].body.requestId, first.body.requestId, "a replaced task starts a new request");
    } finally {
      await page.close();
    }
  });

  test("a reply held for the old revision does not paint stars on the replaced task", async () => {
    const page = await open("scenario=team&revision=2");
    try {
      await mode(page, "hold");
      await star(page, 4).click();
      await page.waitForFunction(() => window.__ratingTest.calls.length === 1);
      await rerender(page, 3);
      await mode(page, "ok");
      await page.evaluate(() => { window.__ratingTest.release(); });
      await settle(page);
      assert.equal(await page.getByText(/4\/5/).count(), 0);
      assert.equal(await alert(page).count(), 0);
      assert.equal(await star(page, 4).getAttribute("aria-checked"), "false");
      assert.equal(await star(page, 4).isEnabled(), true);
    } finally {
      await page.close();
    }
  });

  test("a task without a revision cannot be rated", async () => {
    const page = await open("scenario=team");
    try {
      assert.equal(await star(page, 4).isDisabled(), true);
      assert.equal(await page.getByText("rate this task").count(), 0);
      await star(page, 4).click({ force: true });
      await settle(page);
      assert.deepEqual(await calls(page), []);
    } finally {
      await page.close();
    }
  });

  test("a mission-managed refusal and a server error keep their own text", async () => {
    const page = await open("scenario=team&revision=2");
    try {
      await mode(page, "mission");
      await star(page, 3).click();
      await alert(page).waitFor({ timeout: 4000 });
      assert.equal(await alert(page).textContent(), "Run by its mission coordinator. Talk to the coordinator from the mission.");

      await mode(page, "fail");
      await star(page, 3).click();
      await page.getByRole("alert").filter({ hasText: "Server error" }).waitFor({ timeout: 4000 });
      assert.equal(await alert(page).textContent(), "Server error Choosing the same score retries this request.");
    } finally {
      await page.close();
    }
  });

  test("a goal task row sends the revision from the goal entry", async () => {
    const page = await open("scenario=goal");
    try {
      await star(page, 4).waitFor({ timeout: 6000 });
      await page.waitForFunction(() => document.querySelector('[aria-label="4 of 5"]:not([disabled])') !== null, null, { timeout: 6000 });
      await star(page, 4).click();
      await page.getByText(/^4\/5/).waitFor({ timeout: 4000 });
      const sent = await calls(page);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].path, "/teams/team-1/tasks/build/rating");
      assert.equal(sent[0].body.expectedRevision, 2);
      assert.equal(sent[0].body.score, 4);
    } finally {
      await page.close();
    }
  });
});
