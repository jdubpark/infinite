import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { ApiError } from "../apps/web/src/api";
import { HOST_UPDATE_REQUIRED, REENROLLED_MESSAGE, contextSaveBody, contextSaveError } from "../apps/web/src/project-context";

(globalThis as { React?: unknown }).React = React;

const STALE = "Context changed on another device. Reload before saving.";

test("the save body carries the version and binding the editor opened with", () => {
  assert.deepEqual(contextSaveBody({ version: 3, text: "A notes", bindingId: "binding-a" }), { text: "A notes", expectedVersion: 3, expectedBindingId: "binding-a" });
});

test("only the binding-changed refusal reads as a re-enrollment", () => {
  assert.equal(contextSaveError(new ApiError("any host text", 409, "context-binding-changed")), REENROLLED_MESSAGE);
  assert.equal(contextSaveError(new ApiError(STALE, 409, STALE)), STALE);
  assert.equal(contextSaveError(new Error("The host did not respond.")), "The host did not respond.");
});

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || chromium.executablePath();
const skipBrowser = existsSync(executablePath) ? false : "Chromium for Playwright is not installed";
const harness = fileURLToPath(new URL("./web-project-context-harness.tsx", import.meta.url));
const ORIGIN = "http://127.0.0.1/project-context";
type Sent = { path: string; body?: { text?: string; expectedVersion?: number; expectedBindingId?: string }; method?: string };

describe("the shared context editor in a browser", { skip: skipBrowser }, () => {
  let browser: Browser;
  let script = "", styles = "";
  before(async () => {
    const bundle = await build({ entryPoints: [harness], bundle: true, write: false, outdir: "out", format: "iife", jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' } });
    script = bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text;
    styles = bundle.outputFiles.find(file => file.path.endsWith(".css"))?.text ?? "";
    browser = await chromium.launch({ executablePath });
  });
  after(() => browser?.close());

  async function open(scenario: string): Promise<{ page: Page; errors: string[]; puts: () => Promise<Sent[]> }> {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route(`${ORIGIN}*`, route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html><head><link rel="icon" href="data:,"></head><body><div id="root"></div></body></html>' }));
    await page.goto(`${ORIGIN}?scenario=${scenario}`);
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: script });
    await page.waitForSelector("#shared-context");
    const puts = async () => (await page.evaluate(() => (window as unknown as { __contextTest: { requests: Sent[] } }).__contextTest.requests)).filter(item => item.method === "PUT");
    return { page, errors, puts };
  }
  const save = (page: Page) => page.getByRole("button", { name: "Save context" });

  test("each save sends the version and binding from the load or the previous save", async () => {
    const { page, errors, puts } = await open("ok");
    try {
      await page.waitForFunction(() => !(document.querySelector("#shared-context") as HTMLTextAreaElement).disabled);
      await page.fill("#shared-context", "B draft one");
      await save(page).click();
      await page.getByText("Saved for new sessions.", { exact: false }).waitFor();
      await page.fill("#shared-context", "B draft two");
      await save(page).click();
      await page.waitForFunction(() => (window as unknown as { __contextTest: { requests: Sent[] } }).__contextTest.requests.filter(item => item.method === "PUT").length === 2);
      assert.deepEqual((await puts()).map(item => item.body), [
        { text: "B draft one", expectedVersion: 3, expectedBindingId: "binding-a" },
        { text: "B draft two", expectedVersion: 4, expectedBindingId: "binding-a" },
      ]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a re-enrollment refusal says so and keeps the draft in the textarea", async () => {
    const { page, errors } = await open("reenrolled");
    try {
      await page.waitForFunction(() => !(document.querySelector("#shared-context") as HTMLTextAreaElement).disabled);
      await page.fill("#shared-context", "Draft for repository A");
      await save(page).click();
      await page.getByText(REENROLLED_MESSAGE, { exact: true }).waitFor();
      assert.equal(await page.inputValue("#shared-context"), "Draft for repository A");
      assert.equal(await page.getByRole("status").textContent(), REENROLLED_MESSAGE);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a version conflict still shows the host's own text", async () => {
    const { page, errors } = await open("stale");
    try {
      await page.waitForFunction(() => !(document.querySelector("#shared-context") as HTMLTextAreaElement).disabled);
      await page.fill("#shared-context", "Edited");
      await save(page).click();
      await page.getByText(STALE, { exact: true }).waitFor();
      assert.equal(await page.inputValue("#shared-context"), "Edited");
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("nothing can be saved before the context loads", async () => {
    const { page, errors, puts } = await open("pending");
    try {
      assert.equal(await page.locator("#shared-context").isDisabled(), true);
      assert.equal(await save(page).isDisabled(), true);
      assert.deepEqual(await puts(), []);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a host that sends no binding ID disables saving and asks for an update", async () => {
    const { page, errors, puts } = await open("old-host");
    try {
      await page.getByText(HOST_UPDATE_REQUIRED, { exact: true }).waitFor();
      assert.equal(await save(page).isDisabled(), true);
      assert.deepEqual(await puts(), []);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});
