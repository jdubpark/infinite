import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Locator } from "playwright";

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

async function pollUntil(shown: Locator) {
  const page = shown.page();
  for (let step = 0; step < 100 && !await shown.isVisible(); step++) {
    await page.clock.fastForward(500);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await shown.waitFor();
}

describe("mobile workspace navigation", () => {
  let browser: Browser;
  let script: string;

  before(async () => {
    const result = await build({
      stdin: {
        resolveDir: here("."), loader: "tsx",
        contents: `import { useEffect, useState } from "react";
          import { createRoot } from "react-dom/client";
          import { FeedHomeScreen } from "../apps/mobile/src/features/feed/FeedHomeScreen";
          import { Inbox } from "../apps/mobile/src/features/inbox/Inbox";
          import { Board } from "../apps/mobile/src/features/board/Board";
          import { UnderstandingWorkspace } from "../apps/mobile/src/features/understanding/UnderstandingWorkspace";
          import { Create } from "../apps/mobile/src/features/create/Create";
          import { TreeCard } from "../apps/mobile/src/features/swarm/TreeCard";
          import { WorkBriefScreen } from "../apps/mobile/src/features/understanding/WorkBriefScreen";
          import Index from "../apps/mobile/src/app/(tabs)/understanding";
          import Projects from "../apps/mobile/src/app/projects/index";
          import { MachineAccess } from "../apps/mobile/src/components/MachineAccess";
          import { saveConnection } from "../apps/mobile/src/store/connection";
          import { Stack, connection } from "./fixtures/mobile-navigation-native";
          void saveConnection({ ...connection, id: "den", label: "Den" }).then(() => saveConnection(connection));
          function Reopened({ children }) {
            const [visit, setVisit] = useState(0);
            useEffect(() => { window.reopen = () => setVisit(value => value + 1); }, []);
            return <div key={visit}>{children}</div>;
          }
          createRoot(document.querySelector("#root")).render(<Stack render={path => path === "/board"
            ? <MachineAccess tab connection={connection}><Reopened><Board connection={connection} machines={[connection]} /></Reopened></MachineAccess>
            : path === "/projects" ? <Projects />
            : path === "/new" ? <Create connection={connection} />
            : path === "/tree" ? <TreeCard width={320} onOpenTeam={() => {}} onPressMonkey={() => {}}
                tree={{ kind: "team", title: "Search", subtitle: "", detail: "", waiting: 0, branches: [], cost: { text: "≥ $5.00", spoken: "at least $5.00" } }} />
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
          builder.onResolve({ filter: /^(react-native(-svg|-safe-area-context)?|expo-router|expo-crypto|expo-speech|expo-secure-store|.*\/store\/machines|.*\/dictation\/(DictationControls|useDictation))$/ },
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

  async function open(path: string, me: Record<string, unknown> = { role: "owner" }, missing = "") {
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
    responses.delete(missing);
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
      await route.fulfill({ json: { id: "new" } });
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
