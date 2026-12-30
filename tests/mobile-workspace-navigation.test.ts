import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Page } from "playwright";
import { catalog, groups, observedAt, origin, pollUntil, reader, setupWorkspacePhone, work } from "./fixtures/mobile-workspace-harness.ts";

describe("mobile workspace navigation", () => {
  const open = setupWorkspacePhone();

  test("repository search shows the matching name and opens its architecture in the selected workspace", async t => {
    const { page, button } = await open("/understanding");
    t.after(() => page.close());
    await page.getByLabel("Find a workspace or repository").fill("server");
    await button("Open architecture for Library, server").click();
    await page.getByText("Stores the collection.").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("repository"), "server");
    assert.equal(await page.getByText("Reads books offline.").count(), 0);
  });

  test("a workspace opens on architecture and the work record leads to its own repository", async t => {
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    await page.getByText(/Reads books offline\.|Sync books/).first().waitFor();
    assert.equal(await page.getByText("Reads books offline.").count(), 1);
    assert.equal(await page.getByText("Sync books").count(), 0);
    await button("Workspace sections").click();
    await button("Work").click();
    await page.getByText("Sync books").waitFor();
    await button("Open architecture for server").click();
    await page.getByText("Stores the collection.").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("machine"), "studio");
    await page.goBack();
    await page.getByText("Sync books").waitFor();
  });

  test("component details stay readable during refresh and disappear when the host revokes access", async t => {
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    await page.getByText("Reads books offline.").waitFor();
    await button("Workspace sections").click();
    await button("Components").click();
    await button("Open Book reader").click();
    await button("Source details").click();
    const record = page.getByText("Component ID · reader", { exact: true });
    await record.waitFor();
    const endpoint = "**/understanding/components/reader";
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    await page.route(endpoint, async route => {
      await gate.promise;
      await route.fulfill({ status: 403, json: { error: "Access revoked" } });
    });
    const refreshing = page.waitForRequest(endpoint);
    await page.clock.fastForward(5100);
    await refreshing;
    assert.ok(await record.isVisible());
    gate.resolve();
    const denied = page.getByRole("heading", { name: "Access unavailable" });
    await denied.waitFor();
    assert.equal(await record.count(), 0);
    assert.equal(await page.getByText("Reads stored pages.").count(), 0);
    assert.equal(await button("Workspace sections").count(), 0);
    await page.route("**/api/**", route => route.abort());
    await page.goBack();
    await page.goBack();
    assert.equal(new URL(page.url()).pathname, "/understanding/library");
    assert.equal(new URL(page.url()).search, "");
    await denied.waitFor();
    assert.equal(await page.getByText("Reads books offline.").count(), 0);
  });

  test("losing read access to earlier briefs also clears a retained work brief", async t => {
    const { page, button } = await open("/understanding/work");
    t.after(() => page.close());
    const savedTitle = page.getByText("Sync work brief", { exact: true });
    await savedTitle.waitFor();
    await button("Open component").click();
    await page.getByText("Reads stored pages.").waitFor();
    await button("Workspace sections").click();
    await button("Architecture").click();
    await button("Changes and earlier briefs").click();
    await page.route("**/understanding/briefs?*", route => route.fulfill({ status: 401, json: { error: "Expired" } }));
    await button("Show earlier briefs").click();
    const denied = page.getByRole("heading", { name: "Access unavailable" });
    await denied.waitFor();
    await page.route("**/api/**", route => route.abort());
    await page.goBack();
    await page.goBack();
    assert.equal(new URL(page.url()).pathname, "/understanding/work");
    await denied.waitFor();
    assert.equal(await savedTitle.count(), 0);
  });

  test("a workspace removed between membership and overview reads clears the work brief underneath", async t => {
    const { page, button } = await open("/understanding/work");
    t.after(() => page.close());
    await page.getByText("Sync work brief", { exact: true }).waitFor();
    let removed = false;
    await page.route("**/api/project-groups", route => route.fulfill({ json: { groups: removed ? [] : groups } }));
    await page.route("**/api/project-groups/library/understanding", route => {
      removed = true;
      return route.fulfill({ status: 404, json: { code: "understanding-catalog", error: "Workspace missing" } });
    });
    await button("Open component").click({ timeout: 15000 });
    const missing = page.getByRole("heading", { name: "Workspace unavailable" });
    await missing.waitFor();
    assert.equal(await page.getByText("Sync work brief", { exact: true }).count(), 0);
    await page.route("**/api/**", route => route.abort());
    await page.goBack();
    assert.equal(new URL(page.url()).pathname, "/understanding/work");
    await missing.waitFor();
  });

  for (const screen of ["library", "work"]) {
    const brief = screen === "work";
    const endpoint = brief ? "**/understanding/work/*" : "**/api/project-groups/library/understanding";
    const title = brief ? "Sync work brief" : "Reads books offline.";

    test(`the ${screen} screen recognizes a legacy 404 while membership is confirmed`, async t => {
      const { page } = await open(`/understanding/${screen}`);
      t.after(() => page.close());
      const detail = page.getByText(title, { exact: true });
      await detail.waitFor();
      await page.route(endpoint, route => route.fulfill({ status: 404, json: { error: "Endpoint not found" } }));
      await page.clock.fastForward(5100);
      await detail.waitFor({ state: "detached" });
      assert.ok(await page.getByText("Update required").isVisible());
    });

    test(`the ${screen} screen retries a failed membership check after a 404`, async t => {
      const { page } = await open(`/understanding/${screen}`);
      t.after(() => page.close());
      const detail = page.getByText(title, { exact: true });
      await detail.waitFor();
      const membership = "**/api/project-groups";
      await page.route(endpoint, async route => {
        await page.route(membership, probe => probe.fulfill({ status: 503, json: { error: "Unavailable" } }), { times: 1 });
        await route.fulfill({ status: 404, json: { code: brief ? "understanding-work" : "understanding-catalog" } });
      }, { times: 1 });
      await page.clock.fastForward(5100);
      await detail.waitFor({ state: "detached" });
      assert.equal(await page.getByText(/Update required|This work is no longer available/).count(), 0);
      if (!brief) await page.getByText(/Offline · cached overview/).waitFor();
      else await page.getByText("Could not verify workspace access. Pull to retry.").waitFor();
      await page.route(membership, route => route.fulfill({ json: { groups: [] } }));
      if (brief) await page.route(endpoint, route => route.fulfill({ status: 404, json: { code: "understanding-work" } }));
      await page.clock.fastForward(5100);
      await page.getByRole("heading", { name: "Workspace unavailable" }).waitFor();
      assert.equal(await detail.count(), 0);
    });
  }

  test("work brief refresh rejects the same work ID from another workspace", async t => {
    const { page } = await open("/understanding/work");
    t.after(() => page.close());
    const title = page.getByText("Sync work brief", { exact: true });
    await title.waitFor();
    await page.route("**/understanding/work/*", route => route.fulfill({ json: { ...work, workspaceId: "shelf", title: "Other scope" } }));
    await page.clock.fastForward(5100);
    await title.waitFor({ state: "detached" });
    assert.equal(await page.getByText("Other scope").count(), 0);
    await page.getByText("This work is not available in this workspace.").waitFor();
  });

  test("maintenance waits for review and keeps the latest policy fields when retrying a switch", async t => {
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    let saved = { ...catalog, policy: { enabled: false, synthesis: true, delivery: true, intervalMinutes: 30, dailyJobLimit: 10 } };
    const reviewing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    await page.route("**/understanding/catalog", async route => {
      const snapshot = saved;
      if (snapshot.revision === 2) {
        reviewing.resolve();
        await release.promise;
      }
      await route.fulfill({ json: snapshot });
    });
    const endpoint = "**/understanding/catalog/policy";
    await page.route(endpoint, route => {
      saved = { ...saved, revision: 2, policy: { ...saved.policy, synthesis: false } };
      return route.fulfill({ status: 409, json: { error: "Catalog changed" } });
    }, { times: 1 });
    await button("Workspace sections").click();
    await button("Maintenance").click();
    const first = page.waitForRequest(endpoint);
    await page.getByRole("switch", { name: "Automatic updates" }).click();
    const original = (await first).postDataJSON();
    await reviewing.promise;
    await page.getByText("The workspace changed. Loading the saved record…").waitFor();
    saved = { ...saved, revision: 3, policy: { ...saved.policy, intervalMinutes: 120, dailyJobLimit: 4 } };
    await page.clock.fastForward(5100);
    await page.getByText("Every 120 minutes · up to 4 refreshes a day").waitFor();
    release.resolve();
    await page.getByText("Current saved record (r2)").waitFor();
    await button("Reload catalog").waitFor();
    assert.ok(await button("Resubmit draft").isDisabled());
    await button("Reload catalog").click();
    await page.getByText("Every 120 min · daily limit 4").waitFor();
    await page.getByText("The workspace changed. Review the saved record before resubmitting your draft.").waitFor();
    await page.route(endpoint, route => route.fulfill({ json: saved }));
    const retry = page.waitForRequest(endpoint);
    await button("Resubmit draft").click();
    const submitted = (await retry).postDataJSON();
    assert.notEqual(submitted.requestId, original.requestId);
    assert.equal(submitted.revision, 3);
    assert.deepEqual(submitted.value, { ...saved.policy, enabled: true });
  });

  test("a timed out check survives a component edit and its late retry leaves the selected behavior intact", async t => {
    const { page, button } = await open("/understanding/library?view=components");
    t.after(() => page.close());
    const behaviors = ["open", "close"].map(id => ({
      id, revision: 1, updatedAt: observedAt, freshness: "current", status: "unchecked", coverage: [], sources: [], runs: [],
      definition: {
        id, title: id, componentId: reader.id, sourceSnapshotId: "source", planRevisions: [], assumptions: [], exclusions: [],
        current: { initial: "idle", states: [{ id: "idle", label: "Idle" }], variables: [], transitions: [], properties: [] }, planned: null,
      },
    }));
    const run = { id: "recorded", startedAt: observedAt, finishedAt: null, state: "running", definitionRevision: 1, current: null, planned: null };
    const component = { ...reader, current: { ...reader.current, snapshotId: "source" } };
    await page.route("**/understanding/components/reader", route => route.fulfill({ json: { component, relationships: [], coverage: [], behaviors } }));
    await page.route("**/understanding/behaviors/open", route => route.fulfill({ json: behaviors[0] }));
    const earlier = { ...run, id: "recent", state: "interrupted", finishedAt: observedAt };
    await page.route("**/understanding/behaviors/close", route => route.fulfill({ json: {
      ...behaviors[1], status: "stale", runs: [earlier],
    } }));
    const endpoint = "**/understanding/behaviors/open/run";
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    await page.route(endpoint, async route => {
      await release.promise;
      await route.fulfill({ json: { ...behaviors[0], status: "running", runs: [run] } });
    });
    await button("Open Book reader").click();
    const first = page.waitForRequest(endpoint);
    await button("Run check").click();
    const original = (await first).postDataJSON();
    assert.ok(original.requestId);
    await button("Edit component").click();
    await button("Cancel").waitFor();
    await page.clock.fastForward(12010);
    await button("Cancel").click();
    const retry = page.waitForRequest(endpoint);
    await button("Retry same check request").click();
    assert.deepEqual((await retry).postDataJSON(), original);
    await page.getByRole("tab", { name: "close · r1" }).click();
    const recent = button("Select run 1, interrupted");
    await recent.waitFor();
    const response = page.waitForResponse(endpoint);
    release.resolve();
    await (await response).finished();
    await button("Source and plan revisions (0 files)").click();
    await page.getByText("Current source · source").waitFor();
    assert.ok(await recent.isVisible());
    await page.route("**/understanding/components/reader", route => route.fulfill({ json: {
      component, relationships: [], coverage: [], behaviors: [behaviors[0], { ...behaviors[1], status: "running", runs: [earlier, run] }],
    } }));
    await page.clock.fastForward(5100);
    await button("Select run 2, running").waitFor();
  });

  test("a cached overview hides an unsaved project and preserves the original retry after a timeout", async t => {
    const { page, button } = await open("/understanding/library?view=catalog");
    t.after(() => page.close());
    await button("New project").click();
    const project = page.getByLabel("Project name");
    await project.fill("Annotations");
    await button("Repositories, None selected").click();
    await button("server").click();
    await button("Done").click();
    await button("Repositories, server").waitFor();
    async function disconnect() {
      const endpoint = "**/api/project-groups/library/understanding";
      await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: "Unavailable" } }));
      await pollUntil(page.getByText(/Offline · cached overview/));
      assert.equal(await project.count(), 0);
      assert.equal(await button("Retry same save").count(), 0);
      await page.unroute(endpoint);
      await pollUntil(project);
      assert.equal(await project.inputValue(), "Annotations");
    }
    await disconnect();
    const endpoint = "**/understanding/catalog/projects";
    const first = page.waitForRequest(endpoint);
    const delayed = Promise.withResolvers<void>();
    t.after(() => delayed.resolve());
    await page.route(endpoint, async route => {
      await delayed.promise;
      await route.fulfill({ json: catalog });
    }, { times: 1 });
    await button("Save").click();
    const original = (await first).postDataJSON();
    assert.ok(original.requestId);
    assert.deepEqual(original.value.repositoryIds, ["server"]);
    await page.clock.fastForward(12010);
    await button("Retry same save").waitFor();
    delayed.resolve();
    await disconnect();
    await page.route(endpoint, route => route.fulfill({ json: catalog }));
    const retried = page.waitForRequest(endpoint);
    await button("Retry same save").click();
    assert.deepEqual((await retried).postDataJSON(), original);
  });

  test("Sessions links straight to waiting goals and keeps the other views and machine tools in its title", async t => {
    const { page, button } = await open("/sessions", {
      role: "owner", teams: { enabled: true }, goals: { enabled: true }, permissions: { decisionLog: 1 }, usage: { enabled: true },
    });
    t.after(() => page.close());
    await button("1 waiting in Goals").waitFor();
    assert.equal(await button("Permission decisions").count(), 0);
    assert.equal(await button("Cost").count(), 0);
    await button("Find a session").click();
    await page.getByLabel("Find a session").fill("unrelated");
    await page.getByText("No matches.").waitFor();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const actions = [["Release halt", "halt/release"], ["Close fuse", "fuse/close"]] as const;
    for (const [label, path] of actions) {
      const endpoint = `**/api/${path}`;
      await page.route(endpoint, async route => {
        await release.promise;
        await route.fulfill({ status: 409, json: { error: `Refused ${path}` } });
      });
      const sent = page.waitForRequest(endpoint);
      await button(label).click();
      await page.evaluate(() => (window as unknown as { openAlert: { press(accept: boolean): void } }).openAlert.press(true));
      await sent;
    }
    await button("1 waiting in Goals").click();
    await page.getByRole("button", { name: /Open goal Sync notes/ }).waitFor();
    for (const [label] of actions) assert.ok(await button(label).isDisabled());
    release.resolve();
    for (const [, path] of actions) await page.getByText(`Refused ${path}`).waitFor();
    await button("New goal").waitFor();
    await button("1 waiting in Sessions").click();
    await page.getByRole("button", { name: /Open Choose a region/ }).waitFor();
    assert.equal(await button("Close session search").count(), 0);
    await button("1 waiting in Goals").click();
    await button("Session views, Goals").click();
    await button("Permission decisions").waitFor();
    await button("Cost").waitFor();
    await button("Teams").click();
    await button("New team").waitFor();
    await button("Session views, Teams").click();
    await page.getByRole("button", { name: /^Sessions.*1 waiting/ }).click();
    await button("New session").waitFor();
    await button("Session views, Sessions").click();
    await button("Cost").click();
    const destination = new URL(page.url());
    assert.equal(destination.pathname, "/cost");
    assert.equal(destination.searchParams.get("machine"), "studio");
  });

  test("Feed shows one current view and loads the timeline chosen in its menu", async t => {
    const { page, button } = await open("/feed", { role: "viewer", capabilities: { feed: 1 } });
    t.after(() => page.close());
    await page.getByText("No posts yet.", { exact: true }).waitFor();
    assert.equal(await button("Following").count(), 0);
    assert.equal(await button("Compose post").count(), 0);
    await button("Feed view, For You").click();
    assert.equal(await button("For You").getAttribute("aria-pressed"), "true");
    await button("Spaces").waitFor();
    await button("Opportunities").waitFor();
    await button("Feed settings").waitFor();
    const request = page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.pathname === "/api/feed/timeline" && url.searchParams.get("tab") === "following";
    });
    await button("Following").click();
    await request;
    await page.getByText("No posts from agents you follow.").waitFor();
    await button("Feed view, Following").click();
    assert.equal(await button("Following").getAttribute("aria-pressed"), "true");
    await button("Debates").click();
    await page.getByText("No active debates.").waitFor();
    await button("Feed view, Debates").click();
    await button("For You").click();
    await page.getByText("No posts yet.", { exact: true }).waitFor();
  });

  test("a mission keeps its Board project and retries the same request across machine switches", async t => {
    const { page, button } = await open("/board");
    t.after(() => page.close());
    await button("Filter board, All projects").click();
    await button("Reader").click();
    await button("New mission").click();
    const objective = page.getByLabel("Mission objective");
    await objective.fill("Sort the books");
    await button("Close new mission").click();
    await button("Filter board, Reader").click();
    await button("Library").click();
    await button("New mission").click();
    assert.equal(await objective.inputValue(), "Sort the books");
    const endpoint = "**/api/missions";
    const unavailable = Promise.withResolvers<void>();
    t.after(() => unavailable.resolve());
    await page.route(endpoint, async route => {
      await unavailable.promise;
      await route.fulfill({ status: 503, json: { error: "Unavailable" } });
    }, { times: 1 });
    const sent = page.waitForRequest(endpoint);
    await button("Start mission").click();
    const body = (await sent).postDataJSON();
    assert.ok(body.requestId);
    assert.equal(body.groupId, "reader");
    assert.equal(body.objective, "Sort the books");
    await button("Close new mission").click();
    await switchBoards(page);
    await button("Mission request pending").click();
    await button("Sending…").waitFor();
    unavailable.resolve();
    const warning = page.getByText(/Delivery is unconfirmed/);
    await warning.waitFor();
    assert.equal(await button("Retry").count(), 1);
    assert.ok(await objective.isDisabled());
    await button("Close new mission").click();
    await switchBoards(page);
    await button("Mission request pending").click();
    const accepted = Promise.withResolvers<void>();
    t.after(() => accepted.resolve());
    await page.route(endpoint, async route => {
      await accepted.promise;
      await route.fulfill({ json: { id: (route.request().postDataJSON() as { requestId: string }).requestId } });
    });
    const retry = page.waitForRequest(endpoint);
    await button("Retry").click();
    assert.deepEqual((await retry).postDataJSON(), body);
    assert.equal(await warning.count(), 0);
    await button("Close new mission").click();
    await switchBoards(page);
    await button("Mission request pending").click();
    assert.ok(await objective.isDisabled());
    assert.equal(await objective.inputValue(), "Sort the books");
    accepted.resolve();
    await objective.waitFor({ state: "detached" });
    await button("New mission").click();
    assert.equal(await objective.inputValue(), "");
    assert.ok(await button("Start mission").isDisabled());
  });

  async function switchBoards(page: Page) {
    for (const machine of ["Travel", "Studio"]) {
      await page.getByRole("button", { name: /^Machine: / }).click();
      await page.getByRole("dialog").getByText(machine, { exact: true }).click();
      await page.getByRole("button", { name: `Machine: ${machine}. Switch or add machines` }).waitFor();
      if (machine === "Travel") await page.getByRole("button", { name: "New mission", exact: true }).waitFor();
    }
  }

  test("a refused mission stays editable in its original project after a machine switch", async t => {
    const { page, button } = await open("/board");
    t.after(() => page.close());
    await button("Filter board, All projects").click();
    await button("Reader").click();
    await button("New mission").click();
    const objective = page.getByLabel("Mission objective");
    await objective.fill("Sort the books");
    await page.route("**/api/missions", route => route.fulfill({ status: 422, json: { error: "Review the objective" } }));
    await page.route("**/api/missions", route => route.fulfill({ status: 503, json: { error: "Unavailable" } }), { times: 1 });
    await button("Start mission").click();
    await button("Retry").click();
    await page.getByText(/Review the objective/).waitFor();
    await button("Close new mission").click();
    await switchBoards(page);
    await button("Review mission request").click();
    assert.equal(await objective.inputValue(), "Sort the books");
    assert.ok(await objective.isEditable());
    await button("Choose project, Reader").waitFor();
    await objective.fill("");
    await button("Close new mission").click();
    assert.equal(await button("Review mission request").count(), 0);
    await button("New mission").click();
    assert.equal(await page.getByText(/Review the objective/).count(), 0);
  });

  test("repository names leave the workspace list and its search once the host revokes access", async t => {
    const { page } = await open("/understanding");
    t.after(() => page.close());
    await page.route("**/api/halt", route => route.fulfill({ json: { readable: true, host: { at: observedAt, by: "Studio laptop" }, projects: [] } }));
    const halt = page.getByText("Halted by the owner for the whole host");
    await pollUntil(halt);
    const search = page.getByLabel("Find a workspace or repository");
    await search.fill("server");
    const match = page.getByRole("button", { name: "Open architecture for Library, server" });
    await match.waitFor();
    await page.route("**/api/project-groups", route => route.fulfill({ status: 401, json: { error: "Expired" } }));
    await pollUntil(page.getByText("This device no longer has access to this machine."));
    assert.equal(await match.count(), 0);
    assert.equal(await halt.count(), 0);
    assert.equal(await search.count(), 0);
    assert.equal(await page.getByText("No workspaces yet.").count(), 0);
  });

  test("a workspace the host removed stays closed on the screens behind it while offline", async t => {
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    await page.getByText("Reads books offline.").waitFor();
    await button("Workspace sections").click();
    await button("Work").click();
    await page.getByText("Sync books").waitFor();
    await page.evaluate(() => {
      const set = Map.prototype.set;
      Map.prototype.set = function (key, value) {
        if (String(key).endsWith("cache.v1.index")) throw new Error("The phone storage is locked");
        return set.call(this, key, value);
      };
    });
    await page.route("**/api/project-groups", route => route.fulfill({ json: { groups: groups.slice(1), suggestions: [] } }));
    const removed = page.getByRole("heading", { name: "Workspace unavailable" });
    await pollUntil(removed);
    await page.route("**/api/**", route => route.abort());
    await page.goBack();
    await removed.waitFor();
    assert.equal(await page.getByText("Reads books offline.").count(), 0);
  });

  test("a rejected save shows the other device's change beside the draft that would replace it", async t => {
    const project = { id: "annotations", name: "Annotations", description: "Margin notes.", repositoryIds: [], revision: 1, archived: false, updatedAt: observedAt };
    const { page, button } = await open("/understanding/library?view=catalog");
    t.after(() => page.close());
    await page.route("**/understanding/catalog", route => route.fulfill({ json: { ...catalog, projects: [project] } }));
    await pollUntil(button("Annotations, Margin notes."));
    await button("Annotations, Margin notes.").click();
    await button("Edit").click();
    await page.getByLabel("Project name").fill("Highlights");
    assert.equal(await button("New project").isVisible(), false);
    await page.route("**/understanding/catalog/projects/annotations", route => route.fulfill({ status: 409, json: { error: "Changed" } }));
    await page.route("**/understanding/catalog", route => route.fulfill({
      json: { ...catalog, revision: 2, projects: [{ ...project, revision: 2, description: "Shared margin notes." }] },
    }));
    await button("Save").click();
    await button("Resubmit draft").waitFor();
    await button("Annotations, Shared margin notes.").waitFor();
    assert.ok(await button("Annotations, Shared margin notes.").isVisible());
    assert.equal(await page.getByLabel("Project name").inputValue(), "Highlights");
  });

  test("closing the component editor returns to the component as it was", async t => {
    const { page, button } = await open("/understanding/library?component=reader");
    t.after(() => page.close());
    await button("Source details").click();
    const record = page.getByText("Component ID · reader", { exact: true });
    await record.waitFor();
    await button("Edit component").click();
    await button("Cancel").waitFor();
    assert.equal(await record.isVisible(), false);
    await button("Cancel").click();
    assert.ok(await record.isVisible());
  });

  test("an expanded diagram keeps its Close button when a refresh can no longer draw it", async t => {
    const diagram = { id: "flow", title: "Sync flow", kind: "change", basis: "observed", direction: "LR", nodes: [], edges: [], groups: [], citations: [], coverage: [] };
    const brief = (parseError: string | null) => ({ ...work, sections: [{ id: "changes", title: "Changes", blocks: [{ kind: "diagram", diagram: { ...diagram, parseError } }] }] });
    const { page, button } = await open("/understanding/work");
    t.after(() => page.close());
    const endpoint = "**/understanding/work/mission%3Async";
    await page.route(endpoint, route => route.fulfill({ json: brief(null) }));
    const expand = page.getByRole("button", { name: /^Expand diagram/ });
    await pollUntil(expand);
    await expand.click();
    const dialog = page.getByRole("dialog");
    await button("Close").waitFor();
    await page.route(endpoint, route => route.fulfill({ json: brief("Unknown arrow") }));
    await pollUntil(dialog.getByText("Unknown arrow"));
    await button("Close").click();
    assert.equal(await dialog.count(), 0);
  });

  test("a mission accepted after the Board reopened cannot be sent a second time", async t => {
    const { page, button } = await open("/board");
    t.after(() => page.close());
    const delayed = Promise.withResolvers<void>();
    t.after(() => delayed.resolve());
    let sent = 0;
    await page.route("**/api/missions", async route => {
      sent++;
      await delayed.promise;
      await route.fulfill({ json: { id: (route.request().postDataJSON() as { requestId: string }).requestId } });
    });
    await button("New mission").click();
    const objective = page.getByLabel("Mission objective");
    await objective.fill("Sort the books");
    await button("Start mission").click();
    await button("Close new mission").click();
    await page.evaluate(() => (window as unknown as { reopen(): void }).reopen());
    await button("Mission request pending").click();
    assert.equal(await objective.inputValue(), "Sort the books");
    delayed.resolve();
    await objective.waitFor({ state: "detached" });
    await button("New mission").click();
    await button("Start mission").waitFor();
    assert.equal(await objective.inputValue(), "");
    assert.ok(await button("Start mission").isDisabled());
    await objective.fill("Label the shelves");
    assert.ok(await button("Start mission").isEnabled());
    assert.equal(sent, 1);
  });

  test("a new session keeps the project it showed when another project appears first", async t => {
    const checkout = (id: string, name: string) => ({ id, name, repos: [{ projectId: id, name: id, checkouts: [{ projectId: id, name: id }] }] });
    const me = { role: "owner", backends: ["infinite"], backendProviders: { infinite: ["codex"] }, projects: [{ id: "beta", name: "Beta" }, { id: "alpha", name: "Alpha" }] };
    const { page, button } = await open("/new", me);
    t.after(() => page.close());
    await page.route("**/api/project-groups", route => route.fulfill({ json: { groups: [checkout("beta", "Beta")], suggestions: [] } }));
    await pollUntil(button("Project, Beta"));
    await page.getByLabel("Session name").fill("Trim the index");
    await page.route("**/api/project-groups", route => route.fulfill({ json: { groups: [checkout("alpha", "Alpha"), checkout("beta", "Beta")], suggestions: [] } }));
    await pollUntil(page.locator('[aria-label="Project, Beta"]:enabled'));
    const request = page.waitForRequest(value => new URL(value.url()).pathname === "/api/sessions" && value.method() === "POST");
    await button("Start session").click();
    assert.equal((await request).postDataJSON().projectId, "beta");
  });

  test("a Swarm card shows the least amount its agents have spent", async t => {
    const { page } = await open("/tree");
    t.after(() => page.close());
    await page.getByText("≥ $5.00", { exact: true }).waitFor();
  });

  test("a rejected device key on one workspace also hides the workspace list behind it", async t => {
    const { page } = await open("/understanding");
    t.after(() => page.close());
    await page.getByLabel("Find a workspace or repository").fill("notes");
    await page.route("**/api/project-groups/notes/understanding", route => route.fulfill({ status: 401, json: { error: "Expired" } }));
    await page.getByRole("button", { name: /^Open architecture for Notes/ }).click();
    await page.getByRole("heading", { name: "Access unavailable" }).waitFor();
    await page.route("**/api/**", route => route.abort());
    await page.goBack();
    await page.getByText("This device no longer has access to this machine.").waitFor();
    assert.equal(await page.getByRole("button", { name: /^Open architecture for/ }).count(), 0);
    assert.equal(await page.getByLabel("Find a workspace or repository").count(), 0);
  });

  test("a device key rejected on another request clears the saved overview of that machine", async t => {
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    await page.getByText("Reads books offline.").waitFor();
    await page.route("**/api/**", route => route.abort());
    await pollUntil(page.getByText(/Offline · cached overview/));
    await page.route("**/api/halt", route => route.fulfill({ status: 503, json: { code: "device-refused" } }));
    await pollUntil(page.getByRole("heading", { name: "Access unavailable" }));
    await page.route("**/api/halt", route => route.abort());
    await button("Try again").click();
    await pollUntil(page.getByText("No saved brief. Pull to retry."));
    assert.equal(await page.getByText(/cached overview/).count(), 0);
  });

  test("trying again while the saved overview is still being cleared does not bring it back", async t => {
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    await page.getByText("Reads books offline.").waitFor();
    await page.route("**/api/**", route => route.abort());
    const cached = page.getByText(/Offline · cached overview/);
    await pollUntil(cached);
    await page.evaluate(() => {
      const held = Promise.withResolvers<void>();
      Object.assign(window, { storageHeld: held.promise, releaseStorage: held.resolve });
    });
    await page.route("**/api/halt", route => route.fulfill({ status: 503, json: { code: "device-refused" } }));
    await pollUntil(page.getByRole("heading", { name: "Access unavailable" }));
    await page.route("**/api/halt", route => route.abort());
    await button("Try again").click();
    for (let step = 0; step < 15; step++) {
      await page.clock.fastForward(500);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(await cached.count(), 0);
    }
    await page.evaluate(() => (window as unknown as { releaseStorage(): void }).releaseStorage());
    await pollUntil(page.getByText("No saved brief. Pull to retry."));
    assert.equal(await cached.count(), 0);
  });

  test("a saved overview stays gone when the phone storage was locked while it was being cleared", async t => {
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    await page.getByText("Reads books offline.").waitFor();
    await page.route("**/api/**", route => route.abort());
    await pollUntil(page.getByText(/Offline · cached overview/));
    await page.evaluate(() => {
      const { set, delete: remove } = Map.prototype;
      Map.prototype.set = function (key, value) {
        if (String(key).includes("cache.v1")) throw new Error("The phone storage is locked");
        return set.call(this, key, value);
      };
      Map.prototype.delete = function (key) {
        if (String(key).includes("cache.v1")) throw new Error("The phone storage is locked");
        return remove.call(this, key);
      };
      Object.assign(window, { unlockStorage() { Object.assign(Map.prototype, { set, delete: remove }); } });
    });
    await page.route("**/api/halt", route => route.fulfill({ status: 503, json: { code: "device-refused" } }));
    await pollUntil(page.getByRole("heading", { name: "Access unavailable" }));
    await page.route("**/api/halt", route => route.abort());
    await page.evaluate(() => { (window as unknown as { unlockStorage(): void }).unlockStorage(); });
    await button("Try again").click();
    await pollUntil(page.getByText("No saved brief. Pull to retry."));
    assert.equal(await page.getByText(/cached overview/).count(), 0);
  });

  test("a machine that rejects the device key after the owner switches away stays hidden on return", async t => {
    const { page } = await open("/understanding");
    t.after(() => page.close());
    const rows = page.getByRole("button", { name: /^Open architecture for/ });
    await rows.first().waitFor();
    const select = (id: string) => page.evaluate(machine => (window as unknown as { selectMachine(id: string): void }).selectMachine(machine), id);
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    const endpoint = `${origin}/api/project-groups`;
    await page.route(endpoint, async route => {
      await gate.promise;
      await route.fulfill({ status: 503, json: { code: "device-refused" } });
    });
    const asked = page.waitForRequest(endpoint);
    await page.clock.fastForward(5100);
    await asked;
    await select("den");
    await rows.first().waitFor({ state: "detached" });
    const answered = page.waitForResponse(endpoint);
    gate.resolve();
    await (await answered).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(null))));
    await page.route("**/api/**", route => route.abort());
    await select("studio");
    await page.getByText("This device no longer has access to this machine.").waitFor();
    assert.equal(await rows.count(), 0);
  });

  test("a rejected component save shows the other device's description before it can be sent again", async t => {
    const { page, button } = await open("/understanding/library?component=reader");
    t.after(() => page.close());
    await button("Edit component").click();
    await page.getByLabel("Component name").fill("Page reader");
    const latest = Promise.withResolvers<void>();
    t.after(() => latest.resolve());
    await page.route("**/understanding/catalog/components/reader", route => route.fulfill({ status: 409, json: { error: "Changed" } }));
    await page.route("**/understanding/catalog", route => route.fulfill({ json: { ...catalog, revision: 2 } }));
    await page.route("**/understanding/components/reader", async route => {
      await latest.promise;
      await route.fulfill({ json: { component: { ...reader, description: "Shows each page." }, relationships: [], coverage: [] } });
    });
    await button("Save").click();
    await page.getByText(/^Latest catalog revision: not loaded/).waitFor();
    assert.equal(await page.locator("button:enabled", { hasText: "Resubmit draft" }).count(), 0);
    latest.resolve();
    await page.locator("button:enabled", { hasText: "Resubmit draft" }).waitFor();
    assert.ok(await page.getByText("Shows each page.", { exact: true }).isVisible());
    assert.equal(await page.getByLabel("Component name").inputValue(), "Page reader");
  });

  test("an unconfirmed behavior check keeps its request while the workspace is offline", async t => {
    const model = { initial: "open", states: [{ id: "open", label: "Open" }], transitions: [], variables: [], properties: [] };
    const behavior = { id: "paging", revision: 1, status: "unchecked", freshness: "current", updatedAt: observedAt, sources: [], coverage: [], runs: [],
      definition: { title: "Paging", componentId: reader.id, sourceSnapshotId: "s1", requirementRevision: 1, planRevisions: [], assumptions: [], exclusions: [], current: model, planned: null } };
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    await page.route("**/understanding/components/reader", route => route.fulfill({
      json: { component: { ...reader, current: { ...reader.current, snapshotId: "s1" } }, relationships: [], coverage: [], behaviors: [behavior] },
    }));
    await page.route("**/understanding/behaviors/paging", route => route.fulfill({ json: behavior }));
    const sent: string[] = [];
    const run = /\/understanding\/behaviors\/paging\/run$/;
    page.on("request", request => {
      if (run.test(request.url())) sent.push(request.postDataJSON().requestId);
    });
    await page.route(run, () => {});
    await page.getByText("Reads books offline.").waitFor();
    await button("Workspace sections").click();
    await button("Components").click();
    await button("Open Book reader").click();
    await page.locator("button:enabled", { hasText: "Run check" }).click();
    await page.getByText("Sending…", { exact: true }).waitFor();
    const retry = page.locator("button:enabled", { hasText: "Retry same check request" });
    await pollUntil(retry);
    const endpoint = "**/api/project-groups/library/understanding";
    await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: "Unavailable" } }));
    await pollUntil(page.getByText(/Offline · cached overview/));
    await page.unroute(endpoint);
    await pollUntil(retry);
    const again = page.waitForRequest(run);
    await retry.click();
    await again;
    assert.equal(sent.length, 2);
    assert.ok(sent[0]);
    assert.equal(sent[0], sent[1]);
  });

  const project = (id: string, name: string) => ({ id, name, repos: [{ projectId: id, name: id, checkouts: [{ projectId: id, name: id }] }] });
  const starter = { role: "owner", backends: ["infinite"], backendProviders: { infinite: ["codex"] }, projects: [{ id: "beta", name: "Beta" }, { id: "alpha", name: "Alpha" }] };

  test("a draft session keeps its project when the workspace list arrives late", async t => {
    const { page, button } = await open("/new", starter, "/api/project-groups");
    t.after(() => page.close());
    await button("Project, Beta").waitFor();
    await page.getByLabel("Session name").fill("Trim the index");
    await page.route("**/api/project-groups", route => route.fulfill({ json: { groups: [project("alpha", "Alpha"), project("beta", "Beta")], suggestions: [] } }));
    const read = page.waitForResponse("**/api/project-groups");
    await page.clock.fastForward(4100);
    await read;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(null))));
    const request = page.waitForRequest(value => new URL(value.url()).pathname === "/api/sessions" && value.method() === "POST");
    await button("Start session").click();
    assert.equal((await request).postDataJSON().projectId, "beta");
  });

  test("a draft session cannot start in a project that was hidden after it was written", async t => {
    const { page, button } = await open("/new", starter);
    t.after(() => page.close());
    const show = (...shown: ReturnType<typeof project>[]) =>
      page.route("**/api/project-groups", route => route.fulfill({ json: { groups: shown, suggestions: [] } }));
    await show(project("beta", "Beta"));
    await pollUntil(button("Project, Beta"));
    await page.getByLabel("Session name").fill("Trim the index");
    await show({ ...project("beta", "Beta"), hidden: true } as ReturnType<typeof project>, project("alpha", "Alpha"));
    await pollUntil(button("Project, Select"));
    assert.ok(await button("Start session").isDisabled());
    await button("Project, Select").click();
    await page.getByRole("dialog").getByText("Alpha", { exact: true }).click();
    const request = page.waitForRequest(value => new URL(value.url()).pathname === "/api/sessions" && value.method() === "POST");
    await button("Start session").click();
    assert.equal((await request).postDataJSON().projectId, "alpha");
  });

  test("the offline workspace list does not name or search repositories", async t => {
    const { page } = await open("/understanding");
    t.after(() => page.close());
    await page.getByLabel("Find a workspace or repository").fill("server");
    const match = page.getByRole("button", { name: "Open architecture for Library, server" });
    await match.waitFor();
    await page.route("**/api/**", route => route.abort());
    await pollUntil(page.getByText("No matching workspaces or repositories."));
    assert.equal(await match.count(), 0);
  });

  test("a denied workspace stays gone when the phone storage could not be read at that moment", async t => {
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    await page.getByText("Reads books offline.").waitFor();
    const endpoint = "**/api/project-groups/library/understanding";
    await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: "Unavailable" } }));
    await pollUntil(page.getByText(/Offline · cached overview/));
    await page.evaluate(() => {
      const get = Map.prototype.get;
      Map.prototype.get = function (key) {
        if (String(key).endsWith("cache.v1.index")) { Map.prototype.get = get; throw new Error("The phone storage is locked"); }
        return get.call(this, key);
      };
    });
    await page.route(endpoint, route => route.fulfill({ status: 403, json: { error: "Denied" } }));
    await pollUntil(page.getByRole("heading", { name: "Access unavailable" }));
    await page.route("**/api/**", route => route.abort());
    await button("Try again").click();
    await pollUntil(page.getByText("No saved brief. Pull to retry."));
    assert.equal(await page.getByText(/cached overview/).count(), 0);
  });

  test("a behavior check confirmed by a retry is not offered again when the first request times out", async t => {
    const model = { initial: "open", states: [{ id: "open", label: "Open" }], transitions: [], variables: [], properties: [] };
    const behavior = { id: "paging", revision: 1, status: "unchecked", freshness: "current", updatedAt: observedAt, sources: [], coverage: [], runs: [],
      definition: { title: "Paging", componentId: reader.id, sourceSnapshotId: "s1", requirementRevision: 1, planRevisions: [], assumptions: [], exclusions: [], current: model, planned: null } };
    const { page, button } = await open("/understanding/library");
    t.after(() => page.close());
    await page.route("**/understanding/components/reader", route => route.fulfill({
      json: { component: { ...reader, current: { ...reader.current, snapshotId: "s1" } }, relationships: [], coverage: [], behaviors: [behavior] },
    }));
    await page.route("**/understanding/behaviors/paging", route => route.fulfill({ json: behavior }));
    let sent = 0;
    await page.route("**/understanding/behaviors/paging/run", route => { if (++sent > 1) return route.fulfill({ json: behavior }); });
    await page.getByText("Reads books offline.").waitFor();
    await button("Workspace sections").click();
    await button("Components").click();
    await button("Open Book reader").click();
    const run = page.locator("button:enabled", { hasText: "Run check" });
    await run.click();
    await page.getByText("Sending…", { exact: true }).waitFor();
    const endpoint = "**/api/project-groups/library/understanding";
    await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: "Unavailable" } }));
    await page.clock.fastForward(5100);
    await page.getByText(/Offline · cached overview/).waitFor();
    await page.unroute(endpoint);
    await page.clock.fastForward(5100);
    await page.locator("button:enabled", { hasText: "Retry same check request" }).click();
    await run.waitFor();
    assert.equal(sent, 2);
    await page.clock.fastForward(4000);
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 200)));
    assert.equal(await page.getByText("Retry same check request").count(), 0);
  });

  test("a refused device key hides the Board and its open mission form, and the draft returns with access", async t => {
    const { page, button } = await open("/board");
    t.after(() => page.close());
    await button("New mission").click();
    const objective = page.getByLabel("Mission objective");
    await objective.fill("Sort the books");
    const form = page.locator("[role=dialog]");
    assert.equal(await form.count(), 1);
    await page.route("**/api/**", route => route.fulfill({ status: 503, json: { code: "device-refused" } }));
    const refused = page.getByRole("heading", { name: "Access unavailable" });
    await pollUntil(refused);
    assert.equal(await form.count(), 0);
    assert.equal(await page.getByRole("heading", { name: "Board" }).count(), 0);
    assert.ok(await button("Switch to Den").isVisible());
    await page.route("**/api/**", route => route.abort());
    await button("Try again").click();
    await page.locator("button:enabled", { hasText: "Try again" }).waitFor();
    assert.ok(await refused.isVisible());
    await page.unroute("**/api/**");
    await button("Try again").click();
    await refused.waitFor({ state: "detached" });
    assert.equal(await objective.inputValue(), "Sort the books");
  });

  test("an answer the host sent before it refused the device key does not show the projects again", async t => {
    const { page } = await open("/projects");
    t.after(() => page.close());
    const row = page.getByRole("button", { name: /^Open project Library/ });
    await row.waitFor();
    const earlier = Promise.withResolvers<void>();
    t.after(() => earlier.resolve());
    const endpoint = `${origin}/api/project-groups`;
    await page.route(endpoint, async route => {
      await earlier.promise;
      await route.fulfill({ json: { groups, suggestions: [] } });
    });
    await page.route("**/api/me", route => route.fulfill({ status: 503, json: { code: "device-refused" } }));
    await pollUntil(page.getByRole("heading", { name: "Access unavailable" }));
    assert.equal(await row.count(), 0);
    const answered = page.waitForResponse(endpoint);
    await page.route("**/api/me", route => route.abort());
    earlier.resolve();
    await (await answered).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(null))));
    assert.equal(await row.count(), 0);
  });

  test("editing a component after discarding a conflict starts from the change that caused it", async t => {
    const { page, button } = await open("/understanding/library?component=reader");
    t.after(() => page.close());
    await button("Edit component").click();
    await page.getByLabel("Component name").fill("Page reader");
    const changed = { component: { ...reader, description: "Shows each page." }, relationships: [], coverage: [] };
    await page.route("**/understanding/components/reader", route => route.fulfill({ json: changed }));
    await page.route("**/understanding/catalog", route => route.fulfill({ json: { ...catalog, revision: 2 } }));
    await page.route("**/understanding/catalog/components/reader", route => route.fulfill({ status: 409, json: { error: "Changed" } }));
    await button("Save").click();
    await page.locator("button:enabled", { hasText: "Resubmit draft" }).waitFor();
    await button("Discard draft").click();
    await button("Edit component").click();
    await page.getByLabel("Component name").fill("Page reader");
    const sent = page.waitForRequest("**/understanding/catalog/components/reader");
    await button("Save").click();
    const body = (await sent).postDataJSON();
    assert.equal(body.revision, 2);
    assert.equal(body.value.description, "Shows each page.");
  });

  test("a component that changes while its form opens cannot be overwritten with the older text", async t => {
    const { page, button } = await open("/understanding/library?component=reader");
    t.after(() => page.close());
    await button("Edit component").waitFor();
    const reads: string[] = [];
    let revision = 2;
    await page.route("**/understanding/catalog", async route => {
      reads.push("catalog");
      await route.fulfill({ json: { ...catalog, revision } });
    });
    await page.route("**/understanding/components/reader", async route => {
      reads.push("component");
      revision = 3;
      await route.fulfill({ json: { component: { ...reader, description: "Shows each page." }, relationships: [], coverage: [] } });
    });
    await button("Edit component").click();
    await page.getByLabel("Component name").fill("Page reader");
    assert.deepEqual(reads.slice(0, 2), ["catalog", "component"]);
    const sent = page.waitForRequest("**/understanding/catalog/components/reader");
    await button("Save").click();
    assert.equal((await sent).postDataJSON().revision, 2);
  });

  test("an owner who becomes a viewer cannot resubmit a component conflict", async t => {
    const { page, button } = await open("/understanding/library?component=reader");
    t.after(() => page.close());
    await button("Edit component").click();
    await page.getByLabel("Component name").fill("Page reader");
    await page.route("**/understanding/catalog/components/reader", route => route.fulfill({ status: 409, json: { error: "Changed" } }));
    await button("Save").click();
    const resubmit = page.locator("button:enabled", { hasText: "Resubmit draft" });
    await resubmit.waitFor();
    await page.route("**/api/me", route => route.fulfill({ json: { role: "viewer" } }));
    let reads = 0;
    await page.route("**/understanding/components/reader", route => route.fulfill(reads++ % 2
      ? { status: 503, json: { error: "Unavailable" } }
      : { json: { component: reader, relationships: [], coverage: [] } }));
    await pollUntil(page.getByText("Read only · only the owner can edit or refresh."));
    assert.equal(await resubmit.count(), 0);
  });
});
