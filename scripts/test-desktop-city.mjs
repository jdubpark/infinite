import assert from "node:assert/strict";
import { chromium, webkit } from "@playwright/test";
import { makeCitySample } from "./desktop-city-sample.mjs";

const entry = new URL("../apps/macos/Sources/InfiniteDesktop/Resources/City/index.html", import.meta.url);
const pictures = process.argv.includes("--screenshots");
const projects = ["Harbor", "Console", "Search", "Journal", "Data service", "Desktop", "Relay", "Atlas", "Dispatch", "Media", "Client", "Scheduler", "Accounts", "Docs"].map((name, i) => ({
  id: name.toLowerCase().replace(" ", "-"), name, groupId: "workspace-" + i, teamReady: true, halted: false,
}));
const agents = projects.slice(0, 10).map((project, i) => ({
  id: "agent-" + i, sessionId: "agent-" + i, projectId: project.id, teamId: "",
  title: ["Index photo captions", "Show pending invitations", "Fix search filters"][i] || "Review " + project.name,
  role: "Solo", state: i === 2 ? "Input requested" : "Working", active: true,
  model: i % 2 ? "Claude Code" : "Codex", needsInput: i === 2, activity: "Read", updatedAt: "2026-01-01T10:00:00Z",
}));
const teams = [
  { id: "team-1", projectId: "harbor", title: "Photo albums", status: "implementing", label: "Implementing", working: true, needsInput: false, branch: "feature/albums", checks: [] },
  { id: "team-2", projectId: "harbor", title: "Local drafts", status: "ready-for-review", label: "Ready for your review", working: false, needsInput: false, branch: "feature/drafts",
    checks: [{ name: "Build", status: "passed" }], revision: 3, verdict: "approved",
    changes: { paths: ["src/views/Editor.tsx", "storage/drafts.ts", "tests/drafts.test.ts"], truncated: false },
    stages: ["Plan", "Build", "Integrate", "Checks", "Review", "You"].map(name => ({ name, state: name === "You" ? "active" : "done" })) },
];
const state = { connected: true, host: "Portside", owner: true, teamsFresh: true, teamsEnabled: true, boardFresh: true, sessionsFresh: true, projects, agents, teams, missions: [], recent: [] };
const areas = ["src/search", "src/views", "src/maps", "docs", "tests", "storage", "src/photos", "scripts", "locales", "src/editor", "src/events", "sync"].map((id, i) => ({ id, files: 10 + i * 2, symbols: 70 + i * 58 }));
const map = { state: "ready", head: "e".repeat(40), builtAt: "2026-01-01T09:00:00Z", lane: "shared", areas,
  links: areas.slice(1).map((a, i) => ({ source: areas[Math.floor(i / 3)].id, target: a.id, weight: 10 - i % 9 })),
  truncated: { areas: false, links: false },
};
const brief = { id: "brief", title: "Search contract", source: "src/search/index.ts:25", body: "Keep empty results distinct from errors.", revision: 2, sessionId: "" };
const proposal = { ...brief, sessionId: "agent-0", messageId: "reply:120", body: "Keep errors distinct from an empty index." };
const context = { observable: true, complete: false, truncated: true, graphQueries: 1, files: [
  { path: "src/search/index.ts", reads: 2, edits: 1, lastAt: "2026-01-01T10:00:00Z" },
] };
const messages = [];
const failures = [];
let workResult = { cancelled: true };
let savingBrief;
let returnMap = map;
let returnLibrary = { revision: 3, briefs: [brief] };
let delayed;
let resolveMap;
const engine = process.argv.includes("--webkit") ? webkit : chromium;
const browser = await engine.launch({ headless: true });
try {
  console.log(engine.name(), browser.version());
  const page = await browser.newPage({ viewport: { width: 1320, height: 828 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(5000);
  page.on("pageerror", e => { console.error(e.message); failures.push(e.message); });
  page.on("request", r => { if (!r.url().startsWith("file:")) failures.push("Unexpected network request"); });
  page.on("console", m => { if (m.type() === "error") { console.error(m.text()); failures.push(m.text()); } });
  await page.exposeFunction("fromCity", async command => {
    messages.push(command);
    switch (command.action) {
      case "map": return delayed && command.projectId === "harbor" ? delayed : returnMap;
      case "library": return command.projectId === "harbor" ? returnLibrary : { revision: 0, briefs: [] };
      case "context": return { sessionId: command.id, ...context };
      case "review": return workResult;
      case "proposals": return { proposals: [proposal], partial: false };
      case "change": {
        if (savingBrief) await savingBrief;
        const c = command.command;
        assert.equal(c.revision, returnLibrary.revision);
        const other = returnLibrary.briefs.filter(b => b.id !== c.id);
        if (c.operation === "save") {
          const previous = returnLibrary.briefs.find(b => b.id === c.id);
          other.push({ ...c, revision: (previous?.revision || 0) + 1, id: c.id || "new-brief" });
        }
        returnLibrary = { revision: returnLibrary.revision + 1, briefs: other };
        return returnLibrary;
      }
      default: return {};
    }
  });
  await page.addInitScript(() => {
    window.webkit = { messageHandlers: { city: { postMessage: command => window.fromCity(command) } } };
  });
  await page.goto(entry.href);
  const receive = snapshot => page.evaluate(value => window.City.receive(value), snapshot);
  const button = name => page.getByRole("button", { name, exact: true });
  const click = name => button(name).click();
  const row = name => page.locator("button.row").filter({ hasText: name }).first().click();
  const visible = text => page.getByText(text, { exact: true }).first().waitFor();
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  async function shot(id) {
    await paint();
    if (!pictures) return;
    if (engine === webkit) {
      const frame = await page.locator("#world").evaluate(el => el.toDataURL("image/jpeg", 0.88));
      console.log("CITY-IMAGE " + id + "-map " + frame.split(",")[1]);
      return;
    }
    const bytes = await page.screenshot({ type: "jpeg", quality: 88 });
    console.log("CITY-IMAGE " + id + " " + bytes.toString("base64"));
  }
  await receive(state);
  await visible("Portside");
  await shot("region");
  const canvas = page.locator("#world");
  const rect = await canvas.boundingBox();
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2 - 20);
  await page.mouse.wheel(0, -50);
  await paint();
  await click("Fit map");
  await paint();
  await page.mouse.move(660, 664);
  assert.equal(await canvas.getAttribute("title"), "Harbor");
  await page.mouse.click(660, 664);
  await visible("src/search");
  await shot("district");
  await row("Local drafts");
  await visible("Reviewer verdict · approved");
  await visible("tests/drafts.test.ts");
  await shot("review");
  await click("Back");
  await row("src/search");
  await visible("10 files");
  await page.getByLabel("Draw connections").check();
  await shot("area");
  await click("Plan work here");
  await paint();
  const plot = await canvas.boundingBox();
  const center = [plot.x + plot.width / 2, plot.y + plot.height / 2 + 22];
  await page.mouse.move(...center);
  assert.equal(await canvas.getAttribute("title"), "Empty plot");
  await shot("placement");
  await page.mouse.click(...center);
  await page.getByLabel("Feature or module").fill("Search by location");
  await page.getByLabel("Objective").fill("Add a location filter to photo search.");
  await page.getByLabel("Objective").evaluate(el => { el.dataset.composing = "yes"; });
  await receive({ ...state, agents: agents.map(a => ({ ...a, activity: "Test" })) });
  assert.equal(await page.getByLabel("Objective").getAttribute("data-composing"), "yes");
  await page.getByLabel("Acceptance checks").fill("Cover a missing location and a match.");
  await page.getByLabel(/Search contract/).check();
  assert.equal(messages.some(m => m.action === "review"), false);
  await shot("blueprint");
  let cancelReview;
  workResult = new Promise(resolve => { cancelReview = resolve; });
  await click("Review blueprint");
  await page.waitForFunction(() => document.body.inert);
  await page.keyboard.press("a");
  await page.keyboard.type("uncommitted");
  assert.equal(await page.getByLabel("Objective").inputValue(), "Add a location filter to photo search.");
  cancelReview({ cancelled: true });
  workResult = { cancelled: true };
  await page.waitForFunction(() => document.querySelector("#details .primary")?.textContent === "Review blueprint");
  const review = messages.find(m => m.action === "review");
  assert.deepEqual(review, { action: "review", projectId: "harbor", title: "Search by location", area: "src/search",
    goal: "Add a location filter to photo search.", checks: "Cover a missing location and a match.", proposal: false,
    briefs: [{ id: "brief", revision: 2 }] });
  assert.equal(await page.getByLabel("Feature or module").inputValue(), review.title);
  await click("Move blueprint");
  await click("Cancel");
  assert.equal(await page.getByLabel("Feature or module").inputValue(), review.title);
  await click("Move blueprint");
  await click("Use nearest");
  assert.equal(await page.getByLabel("Objective").inputValue(), review.goal);
  assert(await page.getByLabel(/Search contract/).isChecked());
  console.log("Blueprint stayed local until review and survived native cancellation.");
  await click("Agents");
  await row("Index photo captions");
  await visible("src/search/index.ts");
  await visible("The host has only part of this session’s activity.");
  await click("Chat");
  await shot("agent");
  assert(messages.some(m => m.action === "chat" && m.projectId === "harbor" && m.id === "agent-0"));
  await click("Review brief proposals");
  await visible("Proposed change");
  await visible(brief.body);
  await visible(proposal.body);
  assert.equal(messages.some(m => m.action === "change"), false);
  await shot("proposal");
  await click("Accept update");
  await visible("Context library");
  const accepted = messages.find(m => m.action === "change");
  assert.deepEqual(accepted, { action: "change", projectId: "harbor", messageId: "reply:120",
    command: { operation: "save", revision: 3, id: "brief", title: brief.title, source: brief.source, body: proposal.body, sessionId: "agent-0" } });
  await row("Search contract");
  await click(brief.source);
  assert.deepEqual(messages.find(m => m.action === "source"), { action: "source", projectId: "harbor", id: "brief", revision: 3 });
  await click("Ask an agent to review");
  await page.waitForFunction(() => !document.querySelector("#details button.primary")?.disabled);
  const request = messages.filter(m => m.action === "review").at(-1);
  assert.equal(request.proposal, true);
  assert.deepEqual(request.briefs, [{ id: "brief", revision: 3 }]);
  await click("Build");
  await visible("A selected brief changed or is missing.");
  assert(await button("Review blueprint").isDisabled());
  await page.getByLabel(/Search contract/).check();
  workResult = { kind: "session", id: "new-session" };
  await click("Review blueprint");
  await visible("The host accepted the blueprint.");
  await receive({ ...state, agents: [{ ...agents[0], title: review.title, id: workResult.id, sessionId: workResult.id }, ...agents] });
  await click("Agents");
  await row(review.title);
  await visible("src/search/index.ts");
  await click("Chat");
  assert.equal(messages.filter(m => m.action === "chat").at(-1).id, workResult.id);
  await click("Library");
  await click("New brief");
  const markup = '<img src="untrusted" onerror="alert(1)">';
  await page.getByLabel("Title", { exact: true }).fill("Test project brief");
  await page.getByLabel("Repository source").fill("docs/guide.md");
  await page.getByLabel("Context", { exact: true }).fill(markup);
  await receive({ ...state, connected: false, sessionsFresh: false });
  assert.equal(await page.getByLabel("Context", { exact: true }).count(), 0);
  await receive(state);
  await click("Library");
  await click("Resume edit");
  assert.equal(await page.getByLabel("Context", { exact: true }).inputValue(), markup);
  let finishSave;
  savingBrief = new Promise(resolve => { finishSave = resolve; });
  await click("Save brief");
  await page.waitForFunction(() => document.body.inert);
  await page.keyboard.press("Escape");
  await page.keyboard.type("unsaved");
  assert.equal(await page.getByLabel("Context", { exact: true }).inputValue(), markup);
  finishSave();
  savingBrief = null;
  await row("Test project brief");
  await visible(markup);
  assert.equal(await page.locator("#details img").count(), 0);
  await click("Remove…");
  await click("Remove");
  await visible("Context library");
  assert.equal(await page.getByText("Test project brief").count(), 0);
  await click("Build");
  await click("Use nearest");
  await page.getByLabel("Feature or module").fill("Pending field test");
  await page.getByLabel("Objective").fill("Exercise uncertain replies.");
  await page.getByLabel("Acceptance checks").fill("One request only.");
  workResult = { kind: "session", pending: true };
  await click("Review blueprint");
  await visible("Check the saved session request in the main window.");
  await receive({ ...state, pending: "session" });
  assert(await button("Build").isDisabled());
  await click("Review request");
  assert.deepEqual(messages.filter(m => m.action === "pending").at(-1), { action: "pending", projectId: "harbor", id: "session" });
  await receive(state);
  await click("Build");
  await click("Use nearest");
  assert.equal(await page.getByLabel("Feature or module").inputValue(), "");
  console.log("Slow replies froze the submitted fields and an uncertain start used the saved request.");
  console.log("Agent activity, native chat routing, and explicit proposal approval passed.");
  await page.setViewportSize({ width: 780, height: 540 });
  await click("Agents");
  await shot("compact");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 780);
  assert.equal(await page.locator("#tools").evaluate(el => el.getBoundingClientRect().right < document.querySelector("#zoom").getBoundingClientRect().left), true);
  await receive({ ...state, connected: false, sessionsFresh: false, teamsFresh: false });
  assert(await button("Build").isDisabled());
  assert(await button("Library").isDisabled());
  await receive({ ...state, owner: false });
  assert(await button("Build").isDisabled());
  await receive({ ...state, projects: [], agents: [], teams: [], connected: false });
  await visible("Connect to a server");
  assert.equal(await page.getByText(brief.body).count(), 0);
  await receive(state);
  await page.setViewportSize({ width: 1320, height: 828 });
  delayed = new Promise(resolve => { resolveMap = resolve; });
  await click("Project directory");
  await click("Refresh projects");
  assert(messages.some(m => m.action === "refresh"));
  await row("Harbor");
  await visible("Reading the code map…");
  returnMap = { state: "disabled" };
  await click("Project directory");
  await row("Console");
  await visible("Code mapping is off for this project.");
  resolveMap(map);
  await paint();
  assert.equal(await page.getByText("src/search", { exact: true }).count(), 0);
  await click("Library");
  await visible("Saved on this Mac for Console.");
  assert.equal(await page.getByText("Search contract", { exact: true }).count(), 0);
  returnMap = { state: "folders", areas: [{ id: "." }, { id: "Sources" }], links: [], graph: { state: "disabled" }, truncated: { areas: false } };
  await click("Console");
  await click("Refresh map");
  await row("Sources");
  await visible("Project folder");
  assert.equal(await page.getByText(/undefined/).count(), 0);
  await click("Build");
  await click("Use nearest");
  await page.getByLabel("Objective").fill("Keep this in the original checkout.");
  const moved = id => ({ ...state, projects: state.projects.map(p => p.id === id ? { ...p, version: "moved" } : p) });
  await receive(moved("harbor"));
  assert.equal(await page.getByLabel("Objective").inputValue(), "Keep this in the original checkout.");
  await receive(moved("console"));
  assert(await page.locator("#panel").isHidden());
  await click("Project directory");
  await row("Console");
  await visible("Sources");
  assert.equal(messages.filter(m => m.action === "map").at(-1).version, "moved");
  await click("Build");
  await click("Use nearest");
  assert.equal(await page.getByLabel("Objective").inputValue(), "");
  await click("Portside");
  await receive({ ...state, projects: Array.from({ length: 1025 }, (_, i) => ({ id: "repo-" + i, name: "Project " + i })), teams: [], agents: [] });
  await paint();
  await click("Next map");
  await visible("2 of 2");
  await click("Previous map");
  await visible("1 of 2");
  await page.getByRole("searchbox").fill("Project 1001");
  await row("Project 1001");
  await visible("Sources");
  await receive(state);
  assert(await page.locator("#panel").isHidden());
  assert.deepEqual(failures, []);
  console.log("Narrow window, read-only state, disconnect and late project response passed.");
  const html = await makeCitySample(entry, { state, map, brief, proposal, context });
  const sample = await browser.newPage({ viewport: { width: 1320, height: 828 }, reducedMotion: "no-preference" });
  sample.setDefaultTimeout(5000);
  sample.on("request", () => failures.push("Unexpected network request from sample"));
  sample.on("pageerror", e => failures.push(e.message));
  sample.on("console", m => { if (m.type() === "error") { console.error(m.text()); failures.push(m.text()); } });
  await sample.setContent(html);
  await sample.getByText("Portside · Offline sample").waitFor();
  const animationChanges = () => sample.locator("#world").evaluate(async el => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await frame();
    await frame();
    const before = el.toDataURL();
    for (let step = 0; step < 15; step++) await frame();
    return el.toDataURL() !== before;
  });
  assert(await animationChanges());
  await sample.locator("#layers").click();
  await sample.getByLabel("Pause animation").check();
  assert.equal(await animationChanges(), false);
  await sample.locator("#build").click();
  await sample.locator("button.row").filter({ hasText: "Harbor" }).click();
  await sample.getByText("Use nearest").click();
  await sample.getByLabel("Feature or module").fill("Offline photo index");
  await sample.getByLabel("Objective").fill("Support offline search.");
  await sample.getByLabel("Acceptance checks").fill("Search without a network.");
  await sample.getByText("Review blueprint").click();
  await sample.getByText("Simulate start").click();
  await sample.getByText("Simulated work").waitFor();
  assert.deepEqual(failures, []);
  console.log("Offline sample opened and simulated a start with no outgoing requests.");
  if (process.argv.includes("--sample")) console.log("CITY-SAMPLE " + Buffer.from(html).toString("base64"));
} finally {
  await browser.close();
}
