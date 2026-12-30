import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FeedTimelineResponse } from "@infinite/attention/feed";
import { EvidenceStore } from "../packages/host/src/evidence/store.js";
import { FeedEngine } from "../packages/host/src/feed-engine.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import { WorkChangeBus } from "../packages/host/src/work-change-bus.js";
import { inProcessHost } from "./helpers.js";

const git = (cwd: string, ...args: string[]) => execFileSync(
  "git",
  ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
).trim();

test("feed status, search, and non-empty cursor timeline reuse the 2s projection window while mutations project immediately on timeline", { timeout: 60000 }, async t => {
  const host = await inProcessHost({
    configure: config => {
      config.feed = { speed: "paused" };
    },
  });
  t.after(() => host.stop());

  const workspace = host.config.projects[0]!.path;
  writeFileSync(join(workspace, "README.md"), "# Rehearsal\n");
  writeFileSync(join(workspace, "check.mjs"), "process.exit(0);\n");
  git(workspace, "init", "--initial-branch=main");
  git(workspace, "add", "README.md", "check.mjs");
  git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "init");
  host.config.projects[0]!.team = { checks: [{ command: process.execPath, args: ["check.mjs"] }] };

  const post1 = await host.fetchApi("/feed/posts", "owner", {
    requestId: randomUUID(),
    body: "First owner post for cursor pagination",
    dispatchMode: "broadcast",
  });
  assert.equal(post1.status, 200);
  const post2 = await host.fetchApi("/feed/posts", "owner", {
    requestId: randomUUID(),
    body: "Second owner post for cursor pagination",
    dispatchMode: "broadcast",
  });
  assert.equal(post2.status, 200);

  const readProjectionDone = async () => {
    const status = await host.fetchApi("/evidence/status", "owner");
    assert.equal(status.status, 200);
    return (status.body?.effects?.itemsTotal?.["feed.projection"]?.done ?? 0) as number;
  };

  const initialTimeline = await host.fetchApi("/feed/timeline?limit=1", "owner");
  assert.equal(initialTimeline.status, 200);
  const firstBody = initialTimeline.body as FeedTimelineResponse;
  assert.equal(firstBody.items.length, 1);
  assert.ok(firstBody.nextCursor, "timeline with >=2 posts and limit=1 must return a non-null nextCursor");
  const afterInitial = await readProjectionDone();
  assert.ok(afterInitial >= 1, "initial timeline must project at least once");

  const statusRes = await host.fetchApi("/feed/status", "owner");
  assert.equal(statusRes.status, 200);
  const searchRes = await host.fetchApi("/feed/search?q=pagination", "owner");
  assert.equal(searchRes.status, 200);
  const cursorRes = await host.fetchApi(`/feed/timeline?limit=1&cursor=${encodeURIComponent(firstBody.nextCursor)}`, "owner");
  assert.equal(cursorRes.status, 200);
  const cursorBody = cursorRes.body as FeedTimelineResponse;
  assert.equal(cursorBody.items.length, 1, "cursor timeline page must return the next post");
  assert.notEqual(cursorBody.items[0]!.id, firstBody.items[0]!.id, "cursor page must advance past the first post");
  const afterReuseWindow = await readProjectionDone();
  assert.equal(afterReuseWindow, afterInitial, "status, search, and cursor timeline must reuse the 2,000 ms projection window");

  const genBefore = host.changeBus.generation;
  const sessionId = randomUUID();
  const createdSession = await host.fetchApi("/sessions", "owner", {
    requestId: sessionId,
    provider: "demo",
    projectId: "rehearsal",
    title: "Projection wake session",
    prompt: "Check projection immediately",
  });
  assert.equal(createdSession.status, 201);
  assert.ok(host.changeBus.generation > genBefore, "session creation must advance WorkChangeBus.generation");

  const immediate = await host.fetchApi("/feed/timeline?limit=50", "owner");
  assert.equal(immediate.status, 200);
  const immediateBody = immediate.body as FeedTimelineResponse;
  assert.ok(
    immediateBody.items.some(item => item.linkedEntity?.id === sessionId),
    "immediate GET /api/feed/timeline without cursor must project and return the new post on the first read",
  );
  assert.ok(await readProjectionDone() > afterReuseWindow, "new WorkChangeBus generation must trigger fresh projection");
});

test("M1 FeedEngine.sync(0) repeats projection when a mutation commits during an in-flight projection", { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-feed-m1-"));
  const evidence = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });
  const store = new FeedStore(evidence);
  const bus = new WorkChangeBus();
  let runCount = 0;
  let releaseFirstRun!: () => void;
  const firstRunEntered = new Promise<void>(resolve => { releaseFirstRun = resolve; });
  let continueFirstRun!: () => void;
  const firstRunGate = new Promise<void>(resolve => { continueFirstRun = resolve; });

  const engine = new FeedEngine({
    config: { stateDir: root, projects: [], feed: { speed: "paused" } } as never,
    store,
    changeBus: bus,
    projector: {
      async sync() {
        runCount += 1;
        if (runCount === 1) {
          releaseFirstRun();
          await firstRunGate;
        }
      },
    } as never,
    runner: { mode: () => "reactor", enabled: () => false, writePost: async () => undefined } as never,
    host: {
      sessions: async () => [],
      teams: () => [],
      goals: () => [],
      missions: () => [],
      projects: () => [],
      readSessionEvents: async () => ({ events: [], cursor: 0, more: false }),
      readBlackboard: () => [],
    } as never,
    halt: { view: () => ({ host: { active: false }, projects: [] }) } as never,
    fuse: { status: () => ({ active: false, tripped: false }) } as never,
  });

  try {
    const firstSync = engine.sync(0);
    await firstRunEntered;

    bus.publish({ kind: "sessions" });
    const secondSync = engine.sync(0);

    continueFirstRun();
    await Promise.all([firstSync, secondSync]);

    assert.ok(runCount >= 2, "M1 sync(0) joining during an in-flight projection must run a fresh projection covering the concurrent mutation");
  } finally {
    await engine.stop();
    bus.close();
    evidence.close();
    rmSync(root, { recursive: true, force: true });
  }
});
