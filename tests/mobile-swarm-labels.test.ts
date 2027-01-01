import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { pollUntil, setupWorkspacePhone } from "./fixtures/mobile-workspace-harness.ts";
import { swarmFixture } from "./fixtures/swarm-data.ts";

describe("spoken labels of the Swarm screen", () => {
  const open = setupWorkspacePhone();

  for (const [role, person] of [["owner", "you"], ["controller", "the owner"], ["viewer", "the owner"]] as const) {
    test(`every label on the ${role}'s device says that work waits on ${person}`, async t => {
      const fixture = swarmFixture(Date.now());
      const me = { role, teams: { enabled: true }, missions: { enabled: true }, projects: fixture.projects };
      const { page, button } = await open("/swarm", me, "", async page => {
        for (const kind of ["sessions", "teams", "missions"] as const)
          await page.route(url => url.pathname === `/api/${kind}`, route => route.fulfill({ json: { [kind]: fixture[kind] } }));
      });
      t.after(() => page.close());
      const speaks = async (...forms: string[]) => {
        await pollUntil(page.locator('[aria-label*="waiting on"]').first());
        const labels = await page.locator('[aria-label*="waiting on"]').evaluateAll(items => items.map(item => item.getAttribute("aria-label")!));
        for (const form of forms) assert.ok(labels.some(label => new RegExp(`^${form}\\d+ waiting on ${person}$`).test(label)), `${form}\n${labels.join("\n")}`);
        assert.deepEqual(labels.filter(label => !label.endsWith(` waiting on ${person}`)), []);
      };
      await speaks("", "Open team fix-login, .+, ");
      await button("Cards view").click();
      await button("Lanes").click();
      await button("Lanes view").waitFor();
      await speaks("", "Open team fix-login, .+, ", "Jump to Build, \\d+ teams?, ", "Build, \\d+ teams? · \\d+ agents? · ");
    });
  }
});
