import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const origin = "http://127.0.0.1";
const groups = [
  { id: "library", name: "Library", repos: ["client", "server"].map(projectId => ({ projectId, name: projectId, checkouts: [] })) },
  ...["Reader", "Notes", "Design", "Accounts", "Shelf"].map(name => ({ id: name.toLowerCase(), name, repos: [] })),
];
const repositories = ["client", "server"].map(id => ({
  id, name: id, state: "ready", checkoutIds: [id], current: [], warnings: [], planned: [], coverage: [],
}));
const observedAt = "2026-01-01T00:00:00Z";
const catalog = { revision: 1, projects: [], features: [], plans: [], coverage: [] };
const reader = {
  id: "reader", name: "Book reader", description: "Shows each book.", repositoryIds: ["client"],
  current: { state: "ready", summary: "Reads stored pages.", sources: [], claims: [] },
  difference: { state: "no plans", planRevisions: [], claims: [] }, planned: [], history: [], coverage: [], paths: [], files: [],
};
const work = {
  schemaVersion: 1, workId: "mission:sync", kind: "mission", title: "Sync work brief", source: { status: "working" },
  narrative: { state: "ready" }, coverage: [], sections: [{ id: "changes", title: "Changes", blocks: [{
    kind: "components", items: [{ componentId: reader.id, name: reader.name, repositoryId: "client", path: "src",
      files: [], filesTotal: 0, taskIds: [], change: "modified" }],
  }] }],
};
const workspace = {
  schemaVersion: 1, workspace: { id: "library", name: "Library", revision: 1 }, observedAt, repositories, coverage: [],
  work: [{ id: "mission:sync", kind: "mission", title: "Sync books", status: "working", repositoryIds: ["server"], updatedAt: observedAt }],
  knowledge: {
    catalog, components: [reader], coverage: [],
    briefs: repositories.map(repo => ({
      repositoryId: repo.id, observedAt, generatedAt: observedAt, state: "ready", diagrams: [], coverage: [],
      brief: { summary: repo.id === "server" ? "Stores the collection." : "Reads books offline.", architecture: [], changes: [], unknowns: [] },
    })),
  },
};

describe("mobile workspace navigation", () => {
  let browser: Browser;
  let script: string;

  before(async () => {
    const result = await build({
      stdin: {
        resolveDir: here("."), loader: "tsx",
        contents: `import { createRoot } from "react-dom/client";
          import { FeedHomeScreen } from "../apps/mobile/src/features/feed/FeedHomeScreen";
          import { Inbox } from "../apps/mobile/src/features/inbox/Inbox";
          import { Board } from "../apps/mobile/src/features/board/Board";
          import { UnderstandingWorkspace } from "../apps/mobile/src/features/understanding/UnderstandingWorkspace";
          import { WorkBriefScreen } from "../apps/mobile/src/features/understanding/WorkBriefScreen";
          import Index from "../apps/mobile/src/app/(tabs)/understanding";
          import { Stack, connection } from "./fixtures/mobile-navigation-native";
          createRoot(document.querySelector("#root")).render(<Stack render={path => path === "/board"
            ? <Board connection={connection} machines={[connection]} />
            : path === "/sessions" ? <Inbox connection={connection} machines={[connection]} />
            : path === "/feed" ? <FeedHomeScreen connection={connection} />
            : path === "/understanding" ? <Index />
            : path === "/understanding/work" ? <WorkBriefScreen connection={connection} workspaceId="library" workId="mission:sync" machine="studio" />
            : <UnderstandingWorkspace connection={connection} workspaceId={path.split("/").pop()} />} />);`,
      },
      bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
      plugins: [{
        name: "phone",
        setup(builder) {
          builder.onResolve({ filter: /^(react-native(-svg|-safe-area-context)?|expo-router|expo-crypto|expo-speech|expo-secure-store|.*\/store\/machines|.*\/dictation\/DictationControls)$/ },
            () => ({ path: here("./fixtures/mobile-navigation-native.tsx") }));
          builder.onResolve({ filter: /^@infinite\/remote$/ }, args =>
            args.importer.endsWith("/api/client.ts") ? { path: here("./fixtures/mobile-queue-answer-native.tsx") } : undefined);
        },
      }],
    });
    script = result.outputFiles[0].text;
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || chromium.executablePath() });
  });
  after(() => browser?.close());

  async function open(path: string, me: Record<string, unknown> = { role: "owner" }) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.clock.install();
    const responses = new Map<string, unknown>([
      ["/api/missions", { id: "new" }], ["/api/me", me], ["/api/board", { items: [] }], ["/api/project-groups", { groups, suggestions: [] }],
      ["/api/sessions", { sessions: [{
        id: "request", title: "Choose a region", createdAt: observedAt, provider: "codex",
        attention: { state: "needs-you", now: "Choose the storage region.", since: observedAt },
      }] }],
      ["/api/teams", { teams: [] }],
      ["/api/goals", { goals: [{ id: "sync", title: "Sync notes", status: "needs-input", cycles: [], updatedAt: observedAt }] }],
      ["/api/feed/timeline", { items: [], nextCursor: null, latestSeq: 0 }], ["/api/feed/status", { newPosts: { count: 0 } }],
      ["/api/feed/profiles", { topAgents: [], swarmAgents: [] }],
      ["/api/halt", { readable: true, projects: [] }], ["/api/decision-queue", { decisions: [] }],
      ["/api/fuse", { authoritative: true, host: { state: "closed", hour: { launches: 0, limit: 10 } }, projects: [] }],
      ["/api/project-groups/library/understanding", workspace],
      ["/api/project-groups/library/understanding/catalog", catalog],
      ["/api/project-groups/library/understanding/work/mission%3Async", work],
      ["/api/project-groups/library/understanding/components", { components: [reader], coverage: [] }],
      ["/api/project-groups/library/understanding/components/reader", { component: reader, relationships: [], coverage: [] }],
      ["/api/project-groups/library/understanding/generated", { projects: [], plans: [], coverage: [], next: null }],
    ]);
    await page.route(`${origin}/**`, route => {
      const key = new URL(route.request().url()).pathname;
      if (key === "/phone.js") return route.fulfill({ contentType: "application/javascript", body: script });
      if (key.startsWith("/api/")) return responses.has(key)
        ? route.fulfill({ json: responses.get(key) })
        : route.fulfill({ status: 404, json: { error: "Unknown request" } });
      return route.fulfill({ contentType: "text/html", body: '<div id="root"></div><script src="/phone.js"></script>' });
    });
    await page.goto(origin + path);
    return { page, button: (name: string) => page.getByRole("button", { name, exact: true }) };
  }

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
      await page.route("**/api/project-groups/library/understanding", route =>
        route.fulfill({ status: 503, json: { error: "Unavailable" } }), { times: 1 });
      await page.clock.fastForward(5100);
      await page.getByText(/Offline · cached overview/).waitFor();
      assert.equal(await project.count(), 0);
      assert.equal(await button("Retry same save").count(), 0);
      await page.clock.fastForward(5100);
      await project.waitFor();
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
    await button("1 waiting in Goals").click();
    await page.getByRole("button", { name: /Open goal Sync notes/ }).waitFor();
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

  test("new missions use the Board project and keep it when the filter changes during a draft", async t => {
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
    const sent = page.waitForRequest(request => new URL(request.url()).pathname === "/api/missions");
    await button("Start mission").click();
    const body = (await sent).postDataJSON();
    assert.equal(body.groupId, "reader");
    assert.equal(body.objective, "Sort the books");
  });
});
