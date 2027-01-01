import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import type { Page, Route } from "playwright";
import type { DecisionEntry } from "../apps/mobile/src/features/permissions/model.ts";
import type { GoalRecordView } from "../packages/attention/src/goal-criteria.ts";
import { observedAt, setupWorkspacePhone } from "./fixtures/mobile-workspace-harness.ts";

type Reply = (route: Route) => Promise<void>;
type Place = {
  name: string; path: string; endpoint: string; read?: [path: string, body: unknown];
  start: string; retry: string; clear: string; refusal: { status: number; code: string; error: string };
  prepare?: (page: Page) => Promise<unknown>; confirmsStart?: true; clearsAtOnce?: true;
};

const entry: DecisionEntry = {
  id: "decision", at: observedAt, workspaceId: "library", projectId: "client", taskId: "task", assignment: "assignment", sessionId: "request", provider: "codex",
  evidenceHash: "hash", action: { tool: "bash", summary: "Read the notes" }, rules: [], tiers: [], verdict: "allow", raised: false, durationMs: null, deliveries: [], marks: [], controls: [],
};
const record: GoalRecordView = { version: 1, latestVersion: 1, rebuilt: false, record: { schemaVersion: 1, criteria: [{
  id: "c1", origin: "owner", statement: "The notes open offline.", check: { kind: "artifact", path: "report.json" }, producer: "host", threshold: { kind: "pass" }, state: "active",
}] } };
const places: Place[] = [
  { name: "a mark on a permission decision", path: "/permissions/decision", endpoint: "/api/permissions/marks", read: ["/api/permissions/decisions/decision", { entry }],
    start: "Mark wrong", retry: "Retry same request", clear: "Clear…", refusal: { status: 404, code: "decision-not-found", error: "No permission decision has that id." },
    prepare: page => page.getByLabel("Why was it wrong?").fill("It reads more than it needs.") },
  { name: "a resume of a session", path: "/lifecycle", endpoint: "/api/sessions/request/resume",
    start: "Resume session", retry: "Retry resume", clear: "Clear…", refusal: { status: 409, code: "routine-starting", error: "A scheduled goal is being admitted for this project." } },
  { name: "a change to the criteria of a goal", path: "/criteria", endpoint: "/api/goals/sync/record", read: ["/api/goals/sync/record", record],
    start: "Retire criterion c1", retry: "Retry same request", clear: "Discard and reload", refusal: { status: 409, code: "goal-control-pending", error: "The goal is changing." }, confirmsStart: true, clearsAtOnce: true },
];

const lost: Reply = route => route.abort();
const answer = ({ status, code, error }: Place["refusal"]): Reply => route => route.fulfill({ status, json: { code, error } });
const confirm = async (page: Page, accept = true) => {
  await page.waitForFunction(() => (window as unknown as { openAlert?: unknown }).openAlert);
  await page.evaluate(value => (window as unknown as { openAlert: { press(accept: boolean): void } }).openAlert.press(value), accept);
};

describe("a request whose first answer was lost", () => {
  const open = setupWorkspacePhone();

  async function phone(t: TestContext, place: Place, replies: Reply[]) {
    const ids: string[] = [];
    const view = await open(place.path, { role: "owner" }, "", async page => {
      if (place.read) await page.route(url => url.pathname === place.read![0], route => route.fulfill({ json: place.read![1] }));
      await page.route(url => url.pathname === place.endpoint, async route => {
        if (route.request().method() !== "POST") return route.fallback();
        ids.push(route.request().postDataJSON().requestId);
        await replies[ids.length - 1]!(route);
      });
    });
    t.after(() => view.page.close());
    const { page, button } = view;
    const alert = (text: string) => page.getByRole("alert").filter({ hasText: text });
    const press = async (name: string, count: number) => {
      await button(name).click();
      if (name === place.start && place.confirmsStart) await confirm(page);
      for (let step = 0; step < 100 && ids.length < count; step++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(ids.length, count);
    };
    const clear = async () => {
      await button(place.clear).click();
      if (!place.clearsAtOnce) await confirm(page);
      await button(place.retry).waitFor({ state: "detached" });
    };
    await place.prepare?.(page);
    return { page, button, alert, press, clear, ids };
  }

  for (const place of places) {
    test(`${place.name}: a refused retry keeps its ID until the owner clears it, and a refused first send does not`, async t => {
      const refused = answer(place.refusal);
      const { page, button, alert, press, clear, ids } = await phone(t, place, [refused, lost, refused, refused, lost]);
      await press(place.start, 1);
      await alert(place.refusal.error).waitFor();
      assert.equal(await alert("unconfirmed").count(), 0, "nothing is unconfirmed after a refused first send");
      assert.equal(await button(place.clear).count(), 0);

      await press(place.start, 2);
      await alert("is unconfirmed").or(alert("Check the session state before retrying")).first().waitFor();
      for (const count of [3, 4]) {
        await press(place.retry, count);
        await alert(place.refusal.error).filter({ hasText: "The first attempt is unconfirmed." }).waitFor();
      }
      if (!place.clearsAtOnce) {
        await button(place.clear).click();
        await confirm(page, false);
        assert.equal(await button(place.retry).isEnabled(), true, "the owner may keep the request");
      }
      await clear();
      await press(place.start, 5);
      const [first, second, third, fourth, fifth] = ids;
      assert.deepEqual([third, fourth], [second, second]);
      assert.equal(new Set([first, second, fifth]).size, 3);
    });

    test(`${place.name}: it cannot be cleared while its answer is still on the way`, async t => {
      const held = Promise.withResolvers<void>();
      const wait: Reply = async route => { await held.promise; await route.abort(); };
      const { page, button, alert, press } = await phone(t, place, [lost, wait]);
      await press(place.start, 1);
      await button(place.clear).waitFor();
      await press(place.retry, 2);
      await page.evaluate(() => (window as unknown as { reopen(): void }).reopen());
      await button("Reload").or(button("Retry resume")).or(button("Retry same request")).first().waitFor();
      assert.equal(await button(place.clear).count(), 0);
      assert.equal(await alert("unconfirmed").count(), 0);
      const failed = page.waitForEvent("requestfailed");
      held.resolve();
      await failed;
    });
  }

  test("a resume that the machine could not confirm keeps its ID", async t => {
    const place = places[1]!;
    const uncertain = answer({ status: 409, code: "delivery-uncertain", error: "Resume may have reached cmux." });
    const { alert, press, clear, ids } = await phone(t, place, [uncertain, uncertain, lost]);
    await press(place.start, 1);
    await alert("Resume may have reached cmux. Check the session state before retrying.").waitFor();
    await press(place.retry, 2);
    await alert("Resume may have reached cmux. The first attempt is unconfirmed.").waitFor();
    await clear();
    await press(place.start, 3);
    assert.equal(ids[1], ids[0]);
    assert.notEqual(ids[2], ids[0]);
  });
});
