import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import {
  FEED_OWNER_PROFILE_ID as OWNER,
  type FeedCreatePostRequest,
  type FeedOpportunitiesResponse,
  type FeedOpportunityActionRequest,
} from "@infinite/attention/feed";
import { feedColors } from "../apps/mobile/src/features/feed/look.ts";
import { openAuthorityLedger } from "../packages/host/src/authority/ledger.js";
import { ProvenanceFlowState } from "../packages/host/src/authority/provenance.js";
import { Blackboard } from "../packages/host/src/evidence/blackboard.js";
import { memberEntryId, memberEntryPostSchema } from "../packages/host/src/evidence/member-entry.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import type { Config } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { feedProvider } from "./fixtures/feed-provider.js";
import { inProcessHost } from "./helpers.js";
import { lineup } from "./mission-harness.js";
import { fixture as teamFixture } from "./team-fixture.js";

function savedTeam(config: Config, title: string): TeamRun {
  const at = new Date(Date.now() - 60_000).toISOString();
  const id = randomUUID();
  const workspace = config.projects[0]!.path;
  const run: TeamRun = {
    id, projectId: "rehearsal", title, objective: title, provider: "demo", parallelism: 1,
    revision: 1, round: 0, status: "ready-for-review", createdAt: at, updatedAt: at,
    workspace, branch: "review", baseCommit: "a".repeat(40),
    tasks: [], decisions: [], checks: [], steering: [], events: [],
    blackboard: { tools: true }, members: [{
      runId: id, memberId: randomUUID(), sessionId: randomUUID(), stopRequestId: randomUUID(),
      revision: 1, role: "scout", title: "Scout", status: "stopped", entryTools: true,
      cwd: workspace, baseCommit: "a".repeat(40), prompt: "Inspect the current behavior.", cursor: 0,
    }],
  };
  const directory = join(config.stateDir, "teams");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const key = readFileSync(config.keyFile);
  writeSealed(join(directory, `${id}.sealed`), key, `team:${id}`, {
    run, prepared: true, fingerprint: "fixture", receipts: {},
  });
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: key });
  try {
    openAuthorityLedger(evidence).saveProvenance("team-run", id, new ProvenanceFlowState().toPersisted());
  } finally {
    evidence.close();
  }
  return run;
}

function reportFinding(config: Config, run: TeamRun, summary: string, seq: number, at: string) {
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: readFileSync(config.keyFile) });
  try {
    const board = new Blackboard(evidence);
    const member = run.members[0]!;
    const entry = memberEntryPostSchema.parse({
      kind: "finding", summary, paths: [], body: { items: [{ source: "Observed search", observation: summary }] },
    });
    const binding = { runId: run.id, memberId: member.memberId, revision: member.revision };
    const result = board.ingest(run, member, [{
      seq, at, envelope: { op: "post", ...binding, requestId: memberEntryId(binding, entry), entry },
    }], []);
    assert.equal(result.result, "stored");
    assert.equal(result.stored, 1);
    assert.equal(result.invalid, 0);
    return memberEntryId(binding, entry);
  } finally {
    evidence.close();
  }
}

test("Projected work supplies optional opportunities, and only the owner can review or act on them", { timeout: 45_000 }, async t => {
  let catalog!: TeamRun;
  let invoice!: TeamRun;
  const host = await inProcessHost({ configure(config) {
    config.feed = { enabled: true, speed: "paused" };
    catalog = savedTeam(config, "Catalog search");
    invoice = savedTeam(config, "Invoice export");
    reportFinding(config, catalog, "Search results take 4 seconds to load", 1, catalog.updatedAt);
    const other = join(dirname(config.keyFile), "other");
    mkdirSync(other);
    config.projects.push({ id: "other", name: "Other", path: other });
  } });
  t.after(() => host.stop());
  const store = host.feed.store;
  const page = async (role: "viewer" | "controller" | "owner" = "viewer"): Promise<FeedOpportunitiesResponse> => {
    const response = await host.fetchApi("/feed/opportunities", role);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.doesNotMatch(JSON.stringify(response.body), /"sourceKey":/);
    return response.body;
  };
  const action = (id: string, input: FeedOpportunityActionRequest, role: "viewer" | "controller" | "owner" = "owner") =>
    host.fetchApi(`/feed/opportunities/${id}/action`, role, input);
  const compose = (input: FeedCreatePostRequest, role: "viewer" | "controller" | "owner" = "owner") =>
    host.fetchApi("/feed/posts", role, input);
  const change = (id: string, kind: FeedOpportunityActionRequest["action"]) => action(id, { requestId: randomUUID(), action: kind });
  const assertNoWork = async () => {
    assert.deepEqual(host.teams.list().map(team => team.id).sort(), [catalog.id, invoice.id].sort());
    assert.deepEqual(host.goals.list(), []);
    assert.deepEqual(await host.manager.list(), []);
  };

  await host.feed.sync();
  const before = store.recentPosts(100);
  const initial = await page();
  assert.deepEqual(await page("controller"), initial);
  assert.deepEqual(await page("owner"), initial);
  assert.equal(initial.suggested.length, 2);
  assert.deepEqual(initial.later, []);
  const improvement = initial.suggested.find(item => item.kind === "improvement");
  const feature = initial.suggested.find(item => item.kind === "feature");
  assert.ok(improvement && feature);
  assert.notEqual(improvement.id, feature.id);
  for (const item of [improvement, feature]) {
    assert.match(item.id, /^[0-9a-f]{64}$/);
    assert.equal(item.projectId, "rehearsal");
    assert.equal(item.projectName, "Rehearsal");
    assert.ok(item.question.trim().endsWith("?"));
    assert.ok(item.benefit.trim() && item.nextStep.trim());
    const source = before.find(post => post.id === item.source.postId);
    assert.ok(source?.sourceKey);
    assert.equal(store.getProfile(source.authorId).origin, "host-entity");
    assert.equal(source.kind, "post");
    assert.equal(source.parentId, null);
    assert.deepEqual(item.source, { postId: source.id, body: source.body, authority: source.authority, createdAt: source.createdAt });
  }
  const finding = store.getPost(improvement.source.postId);
  const receipt = store.getPost(feature.source.postId);
  assert.equal(finding.linkedEntity?.id, catalog.id);
  assert.match(improvement.source.body, /Search results take 4 seconds to load/);
  assert.equal(improvement.source.authority, "agent-claim");
  assert.equal(receipt.linkedEntity?.id, invoice.id);
  assert.equal(feature.source.authority, "host-receipt");
  assert.deepEqual(store.recentPosts(100), before);
  await assertNoWork();

  const draft = {
    authorId: finding.authorId, kind: "post", authority: "agent-claim", stance: "neutral",
    linkedEntity: finding.linkedEntity, body: "Catalog search · Search results take 9 seconds to load. #finding",
  } as const;
  const persona = store.listProfiles().find(profile => profile.origin === "swarm-persona");
  assert.ok(persona);
  const excluded = [
    store.createPost(draft),
    store.createPost({ ...draft, authorId: persona.id, sourceKey: "fixture:persona" }),
    store.createPost({ ...draft, authorId: OWNER, authority: "owner-direction", sourceKey: "compose:fixture" }),
    store.createPost({ ...draft, authority: "swarm-debate", sourceKey: "fixture:debate" }),
    store.createPost({ ...draft, body: "Catalog search · Slow requests with password=example-fixture. #finding", sourceKey: "fixture:sensitive" }),
    store.createPost({ ...draft, kind: "reply", parentId: finding.id, sourceKey: "fixture:reply" }),
    store.createPost({ ...draft, kind: "quote", quotePostId: finding.id, sourceKey: "fixture:quote" }),
    store.createPost({ ...draft, linkedEntity: { kind: "team", id: randomUUID(), projectId: "rehearsal", label: "Deleted catalog" }, sourceKey: "fixture:missing-run" }),
    store.createPost({ ...draft, linkedEntity: { kind: "team", id: invoice.id, projectId: "rehearsal", label: invoice.title, revision: 50 }, sourceKey: "fixture:stale-revision" }),
    store.createPost({ ...draft, sourceKey: "fixture:decision", decision: {
      kind: "team", targetId: catalog.id, decisionId: randomUUID(), question: "Choose a strategy?",
      options: [], requiresOwner: true, resolved: false,
    } }),
  ];
  const filtered = await page();
  assert.deepEqual(filtered, initial);
  assert.ok(filtered.suggested.every(item => excluded.every(post => post.id !== item.source.postId)));

  const laterRequest = { requestId: randomUUID(), action: "later" } as const;
  const discussion = {
    requestId: randomUUID(), opportunityId: improvement.id, replyToId: finding.id,
    dispatchMode: "broadcast", body: "Please compare paging and indexing tradeoffs before any change.",
  } as const;
  for (const role of ["viewer", "controller"] as const) {
    assert.equal((await action(improvement.id, laterRequest, role)).status, 403);
    assert.equal((await compose(discussion, role)).status, 403);
  }
  assert.deepEqual(await page(), initial);
  assert.equal((await change("0".repeat(64), "later")).status, 409);
  for (const bad of [
    { ...discussion, replyToId: receipt.id },
    { ...discussion, quotePostId: receipt.id },
    { ...discussion, dispatchMode: "steer" as const },
    { ...discussion, dispatchMode: "team" as const, replyToId: undefined, projectId: "other" },
    { ...discussion, dispatchMode: "goal" as const, replyToId: undefined, projectId: "other" },
  ]) {
    const result = await compose({ ...bad, requestId: randomUUID() });
    assert.equal(result.status, 409, JSON.stringify(result.body));
  }
  await assertNoWork();
  const saved = await action(improvement.id, laterRequest);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.receipt.kind, "recorded");
  assert.deepEqual((await action(improvement.id, laterRequest)).body, saved.body);
  assert.equal((await action(improvement.id, { ...laterRequest, action: "dismiss" })).status, 409);
  const savedIdea = (await page()).later[0]!;
  assert.notEqual(savedIdea.id, improvement.id);
  assert.deepEqual(savedIdea, { ...improvement, id: savedIdea.id });
  assert.equal((await compose(discussion)).status, 409);
  const fromLater = { ...discussion, requestId: randomUUID(), opportunityId: savedIdea.id };
  const discussed = await compose(fromLater);
  assert.equal(discussed.status, 200, JSON.stringify(discussed.body));
  assert.equal(discussed.body.receipt.kind, "recorded");
  assert.equal(discussed.body.post.parentId, finding.id);
  assert.equal(discussed.body.post.body, discussion.body);
  assert.equal(discussed.body.post.authority, "owner-direction");
  assert.deepEqual((await compose(fromLater)).body, discussed.body);
  assert.equal(store.recentPosts(100).filter(post => post.body === discussion.body).length, 1);
  assert.deepEqual(await page(), { suggested: [feature], later: [savedIdea] });
  await assertNoWork();

  const restored = await change(savedIdea.id, "restore");
  assert.equal(restored.status, 200);
  assert.equal(restored.body.receipt.kind, "recorded");
  const current = (await page()).suggested[0]!;
  assert.deepEqual(current, { ...improvement, id: current.id });
  assert.notEqual(current.id, improvement.id);
  assert.equal((await change(current.id, "dismiss")).status, 200);
  assert.deepEqual(await page(), { suggested: [feature], later: [] });
  assert.equal((await compose({ ...discussion, requestId: randomUUID() })).status, 409);
  assert.equal((await compose({ requestId: randomUUID(), opportunityId: improvement.id, projectId: "rehearsal", dispatchMode: "team", body: "Profile search latency." })).status, 409);
  await host.feed.sync();
  assert.deepEqual(await page(), { suggested: [feature], later: [] });

  const entryId = reportFinding(host.config, catalog, "Search results take 6 seconds to load when paging", 2, new Date().toISOString());
  await host.feed.sync();
  const surfaced = await page();
  assert.equal(surfaced.suggested.length, 2);
  const fresh = surfaced.suggested.find(item => item.kind === "improvement");
  assert.ok(fresh);
  assert.notEqual(fresh.id, improvement.id);
  assert.match(fresh.source.body, /6 seconds to load when paging/);
  assert.equal(fresh.source.authority, "agent-claim");
  const muted = await host.fetchApi(`/feed/profiles/${encodeURIComponent(receipt.authorId)}/action`, "owner", {
    requestId: randomUUID(), action: "mute",
  });
  assert.equal(muted.status, 200);
  const afterMute = await page();
  assert.ok(![...afterMute.suggested, ...afterMute.later].some(item => item.source.postId === receipt.id));
  assert.ok(afterMute.suggested.some(item => item.id === fresh.id));
  const unmuted = await host.fetchApi(`/feed/profiles/${encodeURIComponent(receipt.authorId)}/action`, "owner", {
    requestId: randomUUID(), action: "unmute",
  });
  assert.equal(unmuted.status, 200);
  assert.ok((await page()).suggested.some(item => item.id === feature.id));
  assert.equal((await change(feature.id, "dismiss")).status, 200);
  store.createPost({
    authorId: receipt.authorId, kind: "post", authority: "host-receipt", stance: "neutral",
    linkedEntity: receipt.linkedEntity, body: receipt.body, sourceKey: "fixture:status-repost",
  });
  assert.deepEqual(await page(), { suggested: [fresh], later: [] });
  const withdrawn = await host.fetchApi(`/teams/${catalog.id}/entries/${entryId}/withdraw`, "owner", { requestId: randomUUID() });
  assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body));
  assert.deepEqual(await page(), { suggested: [], later: [] });
  assert.equal((await change(fresh.id, "later")).status, 409);
  assert.equal((await compose({ requestId: randomUUID(), opportunityId: fresh.id, projectId: "rehearsal",
    dispatchMode: "team", body: "Investigate the withdrawn claim." })).status, 409);
  await assertNoWork();
});

test("The existing Feed model turn can suggest an experiment without a second request from the reader", { timeout: 45_000 }, async t => {
  const provider = await feedProvider();
  t.after(() => provider.close());
  const proposal = {
    kind: "feature", question: "Could we flag missing totals before exporting invoices?",
    benefit: "A warning could save people a second download.",
    nextStep: "Compare a sample invoice with and without a tax total.",
  } as const;
  provider.reply.opportunity = proposal;
  const host = await inProcessHost({ configure(config) {
    const apiKeyFile = join(dirname(config.keyFile), "model-key");
    writeFileSync(apiKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    config.feed = { enabled: true, speed: "normal", apiKeyFile, baseUrl: provider.baseUrl };
    savedTeam(config, "Invoice export");
  } });
  t.after(() => host.stop());
  const read = async () => {
    const response = await host.fetchApi("/feed/opportunities", "owner");
    assert.equal(response.status, 200);
    return (response.body as FeedOpportunitiesResponse).suggested[0]!;
  };
  const before = await read();
  assert.match(before.question, /preview/);
  assert.equal(provider.calls.length, 0);
  await host.feed.tick();
  const calls = provider.calls.length;
  const suggestions = provider.calls.map(call => JSON.parse(call.body)).filter(turn => turn.text.format.name === "feed_suggestion");
  assert.equal(suggestions.length, 1);
  assert.match(suggestions[0].input, /Invoice export/);
  assert.equal(suggestions[0].store, false);
  const after = await read();
  assert.notEqual(after.id, before.id);
  assert.deepEqual(after, { ...before, ...proposal, id: after.id });
  const stale = await host.fetchApi("/feed/posts", "owner", {
    requestId: randomUUID(), projectId: before.projectId, opportunityId: before.id, dispatchMode: "goal", body: before.question,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "stale-opportunity");
  assert.deepEqual(await read(), after);
  assert.equal(provider.calls.length, calls);
  assert.equal(host.teams.list().length, 1);
  assert.deepEqual(host.goals.list(), []);
});

test("Restored ideas survive the recent window and a launch survives a lost Feed commit", { timeout: 90_000 }, async t => {
  const fixture = await teamFixture("question", lineup, { feed: { enabled: true, speed: "paused" } });
  t.after(() => fixture.close());
  const { host } = fixture;
  const { config } = host;
  const databasePath = evidenceDatabasePath(config.stateDir);
  await host.stopApi();
  savedTeam(config, "Invoice export");
  await host.start();
  const read = async () => {
    const result = await host.fetchApi("/feed/opportunities");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body as FeedOpportunitiesResponse;
  };
  const change = async (id: string, action: string) => {
    const result = await host.fetchApi(`/feed/opportunities/${id}/action`, "owner", { action, requestId: randomUUID() });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  const [initial] = (await read()).suggested;
  assert.ok(initial);
  await change(initial.id, "later");
  await host.stopApi();
  const evidence = new EvidenceStore({ databasePath, vaultKey: readFileSync(config.keyFile) });
  try {
    const store = new FeedStore(evidence);
    const source = store.getPost(initial.source.postId);
    store.runAtomic(() => {
      for (let n = 0; n < 260; n++) store.createPost({
        authorId: source.authorId, kind: "post", body: "Check complete. #check",
        authority: "host-receipt", stance: "neutral", sourceKey: `receipt:${n}`, linkedEntity: source.linkedEntity,
      });
    });
  } finally {
    evidence.close();
  }
  for (const title of ["Travel alerts", "Order search", "Payment retries", "Profile forms"]) savedTeam(config, title);
  await host.start();
  const saved = await read();
  assert.equal(saved.suggested.length, 3);
  assert.equal(saved.later[0]?.source.postId, initial.source.postId);
  await change(saved.later[0]!.id, "restore");
  await host.stopApi();
  await host.start();
  const restored = (await read()).suggested[0]!;
  assert.equal(restored.source.postId, initial.source.postId);
  assert.notEqual(restored.id, initial.id);
  const db = new DatabaseSync(databasePath);
  const launch = { requestId: randomUUID(), projectId: restored.projectId, opportunityId: restored.id,
    dispatchMode: "goal", body: "Review the invoice preview." };
  try {
    db.exec("CREATE TRIGGER interrupt_receipt BEFORE INSERT ON feed_requests BEGIN SELECT RAISE(ABORT, 'lost receipt'); END");
    const interrupted = await host.fetchApi("/feed/posts", "owner", launch);
    assert.equal(interrupted.status, 502, JSON.stringify(interrupted.body));
    assert.match(interrupted.body.error, /delivery may be uncertain/);
    assert.equal((await host.fetchApi(`/goals/${launch.requestId}`)).status, 200);
    await host.stopApi();
    db.exec("DROP TRIGGER interrupt_receipt");
  } finally {
    db.close();
  }
  await host.start();
  assert.ok(!(await read()).suggested.some(idea => idea.id === restored.id));
  const other = await host.fetchApi("/feed/posts", "owner", { ...launch, requestId: randomUUID() });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, "stale-opportunity");
  const post = await host.fetchApi(`/feed/posts/${restored.source.postId}`);
  const mute = await host.fetchApi(`/feed/profiles/${encodeURIComponent(post.body.focal.authorId)}/action`, "owner", {
    action: "mute", requestId: randomUUID(),
  });
  assert.equal(mute.status, 200, JSON.stringify(mute.body));
  const replay = await host.fetchApi("/feed/posts", "owner", launch);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.receipt.targetId, launch.requestId);
});

async function mountPhoneFeed(t: TestContext) {
  const native = fileURLToPath(new URL("./fixtures/mobile-feed-native.tsx", import.meta.url));
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
      import { createRoot } from "react-dom/client";
      import { FeedHomeScreen } from "./apps/mobile/src/features/feed/FeedHomeScreen";
      import { TweetCard } from "./apps/mobile/src/features/feed/TweetCard";
      const root = createRoot(document.body);
      window.renderReply = post => root.render(<TweetCard post={post} />);
      root.render(<FeedHomeScreen connection={{url: location.origin, token: "fixture"}} />);
    ` },
    bundle: true, write: false, format: "iife", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "mobile-feed", setup(builder) {
      builder.onResolve({ filter: /^(react-native|expo-router|expo-crypto|expo-notifications|expo-speech|expo-secure-store|@infinite\/remote|react-native-safe-area-context|react-native-svg)$/ },
        () => ({ path: native }));
    } }],
  });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || chromium.executablePath() });
  let drainRoutes: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await drainRoutes?.();
    } finally {
      await browser.close();
    }
  });
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  drainRoutes = () => page.unrouteAll({ behavior: "wait" });
  const host = await inProcessHost({ configure(config) {
    config.feed = { enabled: true, speed: "paused" };
    savedTeam(config, "Invoice export");
  } });
  t.after(() => host.stop());
  page.setDefaultTimeout(6_000);
  const writes: FeedCreatePostRequest[] = [];
  const operationLookups: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", err => errors.push(err.message));
  let role: "owner" | "viewer" = "owner";
  await page.route("http://127.0.0.1/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<body></body>" });
    if (!url.pathname.startsWith("/api/")) return route.abort();
    const input = req.postDataJSON();
    const path = url.pathname.slice(4);
    const opHeader = req.headers()["x-infinite-operation-id"];
    if (path.startsWith("/operations/")) operationLookups.push(path);
    const { body, status } = await host.fetchApi(
      path + url.search,
      role,
      input,
      opHeader ? { "X-Infinite-Operation-Id": opHeader } : undefined,
    );
    if (path === "/me") {
      body.projects[0].team = { checks: ["test"] };
      body.teams.enabled = body.goals.enabled = true;
    }
    if (path === "/feed/posts" && input) {
      writes.push(input);
      if (writes.length === 1) return route.abort("failed");
    }
    return route.fulfill({ status, json: body });
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  async function chooseFeedAction(action: string) {
    const menu = page.getByRole("button", { name: /^Feed view, / });
    await menu.click();
    const sheet = page.getByRole("dialog");
    const selected = sheet.getByRole("button", { pressed: true });
    assert.equal(await menu.getAttribute("aria-label"), `Feed view, ${await selected.textContent()}`);
    await sheet.getByRole("button", { name: action, exact: true }).click();
    if (action !== "Feed settings") await button(`Feed view, ${action}`).waitFor();
  }
  async function open(tab = "Opportunities") {
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await chooseFeedAction(tab);
    if (tab === "Opportunities") await page.getByText(/offer a preview before download/).first().waitFor();
  }
  async function checkAppearance(scheme: "dark" | "light") {
    await page.waitForFunction(({ canvas, ink }) => {
      const button = document.querySelector('[role="button"][aria-label^="Feed view, "] > span');
      const paint = document.createElement("span").style;
      paint.color = ink;
      paint.backgroundColor = canvas;
      return button && getComputedStyle(button).color === paint.color
        && Array.from(document.querySelectorAll("div")).some(div => div.contains(button) && div.style.backgroundColor === paint.backgroundColor);
    }, feedColors[scheme]);
  }
  return { host, page, button, open, chooseFeedAction, checkAppearance, errors, writes, operationLookups, asViewer: () => { role = "viewer"; } };
}

test("Phone Spaces starts from a suggestion or typed topic, speaks the live transcript and lets viewers listen", { timeout: 40_000 }, async t => {
  const { host, page, button, open, chooseFeedAction, checkAppearance, errors, asViewer } = await mountPhoneFeed(t);
  await page.emulateMedia({ colorScheme: "light" });
  await open("Spaces");
  const input = page.getByLabel("Discussion topic");
  await input.waitFor();
  await checkAppearance("light");
  const topic = host.feed.readSpaces().suggestions[0]!;
  await button(topic).click();
  assert.equal(await input.inputValue(), topic);
  await button("Start & listen").click();
  await page.getByRole("heading", { name: topic, exact: true }).waitFor();
  await page.waitForFunction(() => !!document.body.dataset.speech);
  const line = await page.evaluate(() => document.body.dataset.speech);
  assert.ok(line);
  await page.getByText(line, { exact: true }).first().waitFor();
  await page.getByText(/ is speaking$/).waitFor();
  await page.getByRole("button", { name: /Ask a follow-up/ }).click();
  await page.getByLabel("Follow-up question").fill("password=private-example");
  await button("Ask").click();
  await page.getByText(/Remove private details/).waitFor();
  assert.equal(await page.evaluate(() => document.body.dataset.speech), line);
  await button("Mute").click();
  await page.waitForFunction(() => !document.body.dataset.speech);
  const question = "Can we bound the cost?";
  await page.getByLabel("Follow-up question").fill(question);
  await button("Ask").click();
  await page.getByText(question, { exact: true }).waitFor();
  await button("End Space").click();
  await page.getByRole("heading", { name: "Last Space" }).waitFor();
  const typed = "Review the cost of another attempt";
  await input.fill(typed);
  await button("Start & listen").click();
  await page.waitForFunction(() => !!document.body.dataset.speech);
  await chooseFeedAction("For You");
  await page.waitForFunction(() => !document.body.dataset.speech);
  asViewer();
  await page.emulateMedia({ colorScheme: "dark" });
  await open("Spaces");
  await page.getByRole("heading", { name: typed }).waitFor();
  await checkAppearance("dark");
  assert.equal(await button("End Space").count(), 0);
  assert.equal(await page.evaluate(() => document.body.dataset.speech), undefined);
  await button("Listen").click();
  await page.waitForFunction(() => !!document.body.dataset.speech);
  const spaceId = host.feed.readSpaces().space!.id;
  await host.feed.manageSpace("owner", { action: "end", requestId: randomUUID(), spaceId });
  await page.getByRole("heading", { name: "Last Space" }).waitFor();
  await page.waitForFunction(() => !document.body.dataset.speech);
  assert.deepEqual(errors, []);
});

test("Phone Feed previews work, restores a saved idea and retries a lost discussion receipt once", { timeout: 45_000 }, async t => {
  const { host, page, button, open, chooseFeedAction, checkAppearance, errors, writes, operationLookups, asViewer } = await mountPhoneFeed(t);
  await page.emulateMedia({ colorScheme: "light" });
  await open();
  await checkAppearance("light");
  await chooseFeedAction("Feed settings");
  assert.equal(await button("Auto appearance").getAttribute("aria-pressed"), "true");
  await page.emulateMedia({ colorScheme: "dark" });
  await checkAppearance("dark");
  await button("Light appearance").click();
  await checkAppearance("light");
  await button("Close Feed settings").click();
  await open();
  await checkAppearance("light");
  await button("Later").click();
  await page.getByRole("heading", { name: "Saved for later" }).waitFor();
  await button("Restore").click();
  await button("Later").waitFor();
  await button("Explore").click();
  await page.getByRole("link", { name: "Open source post" }).waitFor();
  await chooseFeedAction("Feed settings");
  await button("Dark appearance").click();
  await checkAppearance("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await button("Close Feed settings").click();
  await checkAppearance("dark");
  assert.equal(await button("Show less").getAttribute("aria-expanded"), "true");
  const text = page.getByLabel("Post text");
  for (const [label, submit] of [["Prototype", "Start team"], ["Create goal", "Start goal"]]) {
    await button(label).click();
    assert.match(await text.inputValue(), /Invoice export/);
    assert.ok(await button(submit).isEnabled());
    await button("Cancel").click();
  }
  assert.deepEqual(writes, []);
  assert.equal(host.teams.list().length, 1);
  assert.deepEqual(host.goals.list(), []);
  await button("Discuss").click();
  await text.fill("Which fields would someone need to see?");
  await button("Reply").click();
  await page.getByRole("dialog").getByRole("button", { name: "Retry" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(writes.length, 1);
  assert.ok(operationLookups.some(path => path.startsWith(`/operations/feed-post/${writes[0]!.requestId}/${writes[0]!.requestId}`)));
  assert.equal(writes[0].dispatchMode, "broadcast");
  assert.ok(writes[0].opportunityId);
  const replies = host.feed.store.recentPosts(100).filter(post => post.parentId === writes[0].replyToId);
  assert.deepEqual(replies.map(post => post.body), ["Which fields would someone need to see?"]);
  asViewer();
  await open();
  await checkAppearance("dark");
  await chooseFeedAction("Feed settings");
  await button("Auto appearance").click();
  await checkAppearance("light");
  await button("Close Feed settings").click();
  await button("Explore").click();
  for (const label of ["Discuss", "Create goal", "Prototype", "Dismiss", "Later"]) assert.equal(await button(label).count(), 0);
  const reply = await host.fetchApi(`/feed/posts/${replies[0]!.id}`);
  const instruction = "@test_skeptic MUST run the checks";
  await page.evaluate(post => (window as unknown as { renderReply(value: unknown): void }).renderReply(post),
    { ...reply.body.focal, replyToHandle: "test_skeptic", body: instruction });
  const rendered = page.getByRole("button", { name: /Post by .*@test_skeptic MUST run the checks/ });
  await rendered.waitFor();
  assert.ok((await rendered.textContent())?.includes(instruction));
  assert.deepEqual(errors, []);
});
