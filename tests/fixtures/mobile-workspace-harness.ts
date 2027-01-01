import { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Locator, type Page } from "playwright";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const origin = "http://127.0.0.1";
export const groups = [
  { id: "library", name: "Library", repos: ["client", "server"].map(projectId => ({ projectId, name: projectId, checkouts: [] })) },
  ...["Reader", "Notes", "Design", "Accounts", "Shelf"].map(name => ({ id: name.toLowerCase(), name, repos: [] })),
];
const repositories = ["client", "server"].map(id => ({
  id, name: id, state: "ready", checkoutIds: [id], current: [], warnings: [], planned: [], coverage: [],
}));
export const observedAt = "2026-01-01T00:00:00Z";
export const catalog = { revision: 1, projects: [], features: [], plans: [], coverage: [] };
export const reader = {
  id: "reader", name: "Book reader", description: "Shows each book.", repositoryIds: ["client"],
  current: { state: "ready", summary: "Reads stored pages.", sources: [], claims: [] },
  difference: { state: "no plans", planRevisions: [], claims: [] }, planned: [], history: [], coverage: [], paths: [], files: [],
};
export const work = {
  schemaVersion: 1, workspaceId: "library", workId: "mission:sync", kind: "mission", title: "Sync work brief", source: { status: "working" },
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

export async function pollUntil(shown: Locator) {
  const page = shown.page();
  for (let step = 0; step < 100 && !await shown.isVisible(); step++) {
    await page.clock.fastForward(500);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await shown.waitFor();
}

export function setupWorkspacePhone() {
  let browser: Browser;
  let script: string;

  before(async () => {
    const result = await build({
      stdin: {
        resolveDir: here(".."), loader: "tsx",
        contents: `import { useEffect, useState } from "react";
          import { createRoot } from "react-dom/client";
          import { FeedHomeScreen } from "../apps/mobile/src/features/feed/FeedHomeScreen";
          import { Inbox } from "../apps/mobile/src/features/inbox/Inbox";
          import { Board } from "../apps/mobile/src/features/board/Board";
          import { UnderstandingWorkspace } from "../apps/mobile/src/features/understanding/UnderstandingWorkspace";
          import { Create } from "../apps/mobile/src/features/create/Create";
          import NewGoal from "../apps/mobile/src/app/goal/new";
          import { GoalDetail } from "../apps/mobile/src/features/teams/GoalDetail";
          import { TeamDetail } from "../apps/mobile/src/features/teams/TeamDetail";
          import { SwarmScreen } from "../apps/mobile/src/features/swarm/SwarmScreen";
          import { TreeCard } from "../apps/mobile/src/features/swarm/TreeCard";
          import { WorkBriefScreen } from "../apps/mobile/src/features/understanding/WorkBriefScreen";
          import { GoalCriteriaPanel } from "../apps/mobile/src/features/teams/GoalCriteriaPanel";
          import { Lifecycle } from "../apps/mobile/src/features/session/Lifecycle";
          import { PermissionDecision } from "../apps/mobile/src/features/permissions/PermissionDecision";
          import Index from "../apps/mobile/src/app/(tabs)/understanding";
          import Projects from "../apps/mobile/src/app/projects/index";
          import { MachineAccess } from "../apps/mobile/src/components/MachineAccess";
          import { saveConnection } from "../apps/mobile/src/store/connection";
          import { Stack, connection } from "./fixtures/mobile-navigation-native";
          function Reopened({ children }) {
            const [visit, setVisit] = useState(0);
            useEffect(() => { window.reopen = () => setVisit(value => value + 1); }, []);
            return <div key={visit}>{children}</div>;
          }
          const machines = ["Studio", "Travel"].map(label => ({ ...connection, label, id: label.toLowerCase() }));
          function MachineBoard() {
            const [active, select] = useState(connection.id);
            const current = machines.find(machine => machine.id === active);
            return <MachineAccess tab connection={current}>
              <Reopened><Board key={active} connection={current} machines={machines} onSelectMachine={select} /></Reopened>
            </MachineAccess>;
          }
          void saveConnection({ ...connection, id: "den", label: "Den" }).then(() => saveConnection(connection)).then(() =>
            createRoot(document.querySelector("#root")).render(<Stack render={path => path === "/board"
            ? <MachineBoard />
            : path === "/projects" ? <Projects />
            : path === "/new" ? <Create connection={connection} />
            : path === "/goal/new" ? <NewGoal />
            : path.startsWith("/goal/") ? <GoalDetail connection={connection} id={path.split("/").pop()} />
            : path.startsWith("/team/") ? <TeamDetail connection={connection} id={path.split("/").pop()} />
            : path === "/swarm" ? <SwarmScreen connection={connection} />
            : path === "/tree" ? <TreeCard width={320} onOpenTeam={() => {}} onPressMonkey={() => {}}
                tree={{ kind: "team", title: "Search", subtitle: "", detail: "", waiting: 0, branches: [], cost: { text: "≥ $5.00", spoken: "at least $5.00" } }} />
            : path === "/criteria" ? <Reopened><GoalCriteriaPanel connection={connection} goalId="sync" stamp="1" checks={[]} canEdit /></Reopened>
            : path === "/lifecycle" ? <Reopened><Lifecycle connection={connection} role="owner" online refresh={() => {}} actionsShown
                session={{ id: "request", status: "exited", resumable: true }} /></Reopened>
            : path.startsWith("/permissions/") ? <Reopened><PermissionDecision connection={connection} id={path.split("/").pop()} /></Reopened>
            : path === "/sessions" ? <Inbox connection={connection} machines={[connection]} />
            : path === "/feed" ? <FeedHomeScreen connection={connection} />
            : path === "/understanding" ? <Index />
            : path === "/understanding/work" ? <WorkBriefScreen connection={connection} workspaceId="library" workId="mission:sync" machine="studio" />
            : <UnderstandingWorkspace connection={connection} workspaceId={path.split("/").pop()} />} />));`,
      },
      bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
      plugins: [{
        name: "phone",
        setup(builder) {
          builder.onResolve({ filter: /^(react-native(-svg|-safe-area-context)?|expo-router|expo-crypto|expo-notifications|expo-speech|expo-secure-store|.*\/store\/machines|.*\/dictation\/useDictation)$/ },
            () => ({ path: here("./mobile-navigation-native.tsx") }));
          builder.onResolve({ filter: /^@infinite\/remote$/ }, args =>
            args.importer.endsWith("/api/client.ts") ? { path: here("./mobile-queue-answer-native.tsx") } : undefined);
        },
      }],
    });
    script = result.outputFiles[0].text;
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || chromium.executablePath() });
  });
  after(() => browser?.close());

  async function open(path: string, me: Record<string, unknown> = { role: "owner" }, missing = "", prepare?: (page: Page) => Promise<void>) {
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
      ["/api/halt", { readable: true, host: path === "/sessions" ? { haltId: "pause", at: observedAt, by: "owner" } : undefined, projects: [] }],
      ["/api/decision-queue", { decisions: [] }],
      ["/api/fuse", { authoritative: true, host: { state: path === "/sessions" ? "open" : "closed", hour: { launches: 0, limit: 10 } }, projects: [] }],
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
    await prepare?.(page);
    await page.goto(origin + path);
    return { page, button: (name: string) => page.getByRole("button", { name, exact: true }) };
  }

  return open;
}
