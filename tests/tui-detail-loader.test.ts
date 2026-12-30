import assert from "node:assert/strict";
import test from "node:test";
import { entry, openPanels as open, SESSION, team, TEAM_A, TEAM_B, usage, type Handler } from "./fixtures/tui-panels.js";
import { waitForCondition } from "./fixtures/tui-runtime.js";
import { KEPT_PAUSED } from "../packages/host/src/halt/rules.js";

const refused = Object.assign(new Error("Host returned HTTP 503. The host is busy."), { status: 503 });
const rested = () => new Promise(resolve => setTimeout(resolve, 2100));

test("a team's tabs show the run's own data and follow a teams event", async t => {
  let status = "running";
  const ui = await open(t, {
    view: { kind: "team", teamId: TEAM_A, tab: "overview" },
    get: path => path === `/teams/${TEAM_A}` ? team(TEAM_A, "Draft the parser", status) : undefined,
  });
  await ui.shows("running task-1 Draft the parser", "ABC-12", "r3", "Lead the run", "c1 0/1 integrated · The parser reads every file", "provisional evaluator: met");
  status = "integrated";
  ui.emit({ topic: "teams", data: [] });
  await ui.shows("integrated task-1 Draft the parser", "c1 1/1 integrated");
  ui.send("c");
  await ui.shows("npm run check", "1 test failed");
  ui.send("h");
  ui.send("h");
  await ui.shows("The coordinator accepted the plan");
});

test("the selected board entry keeps its summary above its recorded body, and a narrow board reads a body only for an open pane", async t => {
  const get: Handler = path => {
    const observation = path.endsWith("/entry-1") ? "The parser drops trailing commas." : "The lexer keeps comments.";
    if (path.startsWith(`/teams/${TEAM_A}/entries?`)) return { entries: [entry(TEAM_A, 1), entry(TEAM_A, 2)], cursor: 2, more: false };
    if (path.startsWith(`/teams/${TEAM_A}/entries/`)) return { head: {}, body: { items: [{ source: "npm test", observation }] } };
    return path === `/teams/${TEAM_A}` ? team(TEAM_A, "Draft the parser", "running") : undefined;
  };
  const view = { kind: "team", teamId: TEAM_A, tab: "board" } as const;
  const ui = await open(t, { view, get });
  await ui.shows("observation: The lexer keeps comments.");
  ui.send("k");
  await ui.shows("source: npm test", "observation: The parser drops trailing commas.");
  assert.ok(!ui.screen().includes("The lexer keeps comments."));
  assert.equal(ui.screen().split("Note 1").length, 3, "the table and the pane both show the summary");

  const narrow = await open(t, { view, get, cols: 100 });
  await narrow.shows("Note 2");
  assert.equal(narrow.reads(`/teams/${TEAM_A}/entries/entry-2`), 0);
  narrow.send("\r");
  await narrow.shows("observation: The lexer keeps comments.");
});

test("a response for a team that is no longer open is dropped", async t => {
  const answers = new Map<string, (value: unknown) => void>();
  const ui = await open(t, {
    view: { kind: "team", teamId: TEAM_A, tab: "overview" },
    get: path => path === `/teams/${TEAM_A}` || path === `/teams/${TEAM_B}` ? new Promise<unknown>(resolve => { answers.set(path, resolve); }) : undefined,
  });
  await waitForCondition(() => answers.has(`/teams/${TEAM_A}`));
  await ui.shows("Loading…");
  assert.ok(!/No tasks planned yet| r1|● working|●BUILD/.test(ui.screen()), "a run that is still loading claims no tasks, revision, status or stage");
  ui.send(`/team ${TEAM_B}\r`);
  ui.send("o");
  await waitForCondition(() => answers.has(`/teams/${TEAM_B}`));
  answers.get(`/teams/${TEAM_A}`)!(team(TEAM_A, "Draft the parser", "running"));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(!ui.screen().includes("Draft the parser"), "the first run's answer does not show under the second run");
  answers.get(`/teams/${TEAM_B}`)!(team(TEAM_B, "Write the release note", "running"));
  await ui.shows("Write the release note");
});

test("each System tab loads its own routes and nothing else", async t => {
  const ui = await open(t, {
    get: path => {
      if (path === "/usage") return { month: { spent: { usd: 41.25, unpriced: 0 }, previous: { usd: 12, unpriced: 0 }, plansUsd: 20, unmeasuredSessions: 0, partialSessions: 3 }, accounts: [{ id: "metered-api", kind: "metered", month: { usd: 41.25, unpriced: 0 }, balance: null }] };
      if (path.startsWith("/usage/daily?")) return { days: [{ date: "2026-12-15", usd: 3 }, { date: "2026-12-16", usd: 7.5 }] };
      if (path === "/fuse") return {
        host: { state: "closed", hour: { launches: 4, limit: 60 }, day: { available: true, spentUsd: 10, spentUsdLimit: 50 } },
        projects: [
          { projectId: "repo-1", state: "open", trip: { cause: "unmeasurable", window: "day", ownerClose: false }, hour: { launches: 20, limit: 20 } },
          { projectId: "quiet-1", state: "closed", hour: { launches: 0, limit: 20 } },
        ],
      };
      if (path === "/halt") return { readable: true, projects: [{ projectId: "repo-9", haltId: "h", at: "2026-12-16T00:00:00Z", by: "owner", reason: "Disk is full" }] };
      if (path === "/permissions/status") return {
        agent: "active", policyVersion: 7, readiness: { ready: true },
        workspaces: [{ workspaceId: "w1", name: "Alpha", state: "delegated" }, { workspaceId: "w2", name: "Beta", state: "partly-delegated" }, { workspaceId: "w3", name: "Gamma", state: "not-delegated" }],
        rates: { lastHour: { decisions: 3 }, lastDay: { decisions: 19 } }, rateFlags: [], headless: { sessions: [{ state: "served" }, { state: "not-served" }], shadowed: 0 },
      };
      return undefined;
    },
  });
  await ui.system("usage", "u");
  await ui.shows("Month ≥ $41.25 · 3 sessions partly measured", "metered-api", "peak $7.50");
  assert.equal(ui.reads("/fuse") + ui.reads("/halt") + ui.reads("/permissions/status"), 0, "a hidden tab loads nothing");
  ui.send("f");
  await ui.shows("host ● CLOSED", "4/60 launches/h", "repo-1 ◆ OPEN", "Cause: day unmeasurable (closes when the host can measure spend again)", "launches this hour: 1", "repo-9: HALTED", "Disk is full");
  ui.send("p");
  await ui.shows("● READY · active · policy v7", "Alpha, Beta (partly)", "3/h · 19/24h", "1/2 live headless");
  assert.ok(!ui.screen().includes("Gamma"));
});

test("a refused panel shows the host's reason and does not read as empty", async t => {
  let halt: Handler = () => { throw refused; };
  const ui = await open(t, {
    role: "controller",
    get: path => path === "/usage" || path === "/halt" ? halt(path) : path === "/fuse" ? { host: { state: "closed", hour: { launches: 0, limit: 60 } }, projects: [] } : undefined,
  });
  await ui.system("usage", "u");
  await ui.shows("Could not load usage: Host returned HTTP 503. The host is busy.");
  ui.send("f");
  await ui.shows("host ● CLOSED", "Could not load the halt record", "Not loaded.");
  assert.ok(!ui.screen().includes("not halted"), "an unread halt record is never reported as clear");
  ui.send("p");
  await waitForCondition(() => ui.reads("/permissions/status") === 1);
  assert.equal(ui.reads("/permissions/log?limit=100"), 0, "only an owner device asks for the decision log");
  halt = () => ({ readable: true, projects: [] });
  ui.send("f");
  await ui.shows("Host: not halted");
});

test("a confirmed halt drops the old record, and a late answer never brings it back", async t => {
  const clear = { readable: true, projects: [] }, answers: ((value: unknown) => void)[] = [];
  let halt: Handler = () => clear;
  const item = (title: string, result: string) => ({ kind: "team", id: title, title, result, reason: `It is ${result}.` });
  const ui = await open(t, {
    get: path => path === "/halt" ? halt(path) : undefined,
    post: path => {
      halt = () => new Promise(resolve => { answers.push(resolve); });
      return path === "/halt" ? { halt: clear, engaged: true, paused: [], failed: [item("Day run", "failed")] }
        : { halt: clear, released: true, resumed: [], notResumed: [item("Night run", "kept"), { kind: "team", id: "old", title: "Older host run", reason: KEPT_PAUSED }, item("Late run", "held")] };
    },
  });
  await ui.system("fuse", "f");
  await ui.shows("Host: not halted");
  await ui.confirm("/halt on host");
  await ui.shows("Not paused: team Day run. It is failed.");
  assert.match(ui.state().statusMessage ?? "", /1 did not follow the halt change/);
  assert.ok(!ui.screen().includes("not halted"), "the record from before the halt is gone before the next read answers");
  await ui.confirm("/halt off host --keep-paused");
  await ui.shows("Not resumed: team Late run. It is held.");
  assert.ok(!/Night run|Older host run/.test(ui.screen()), "work that the owner kept paused is not a problem, also when an older host sends no result");
  await waitForCondition(() => answers.length === 2);
  answers[1]!(clear);
  await ui.shows("Host: not halted");
  answers[0]!({ ...clear, host: { haltId: "h", at: "2026-12-16T00:00:00Z", by: "owner" } });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(!ui.screen().includes("Host: HALTED"), "the first answer does not replace the second");
});

test("an answered decision and the old status leave the screen before the next read answers", async t => {
  const at = "2026-12-16T00:00:00Z", decision = { id: "d1", question: "Which store?", options: ["SQLite", "Postgres"], createdAt: at, revision: 3 };
  const fails: ((error: Error) => void)[] = [];
  let answered = false;
  const ui = await open(t, {
    get: path => {
      if (path === "/board") return { items: [{ kind: "team", id: TEAM_A, title: "Run Draft the parser", groupId: "proj-1", projectName: "Alpha", column: "needs-input", status: "implementing", detail: "", createdAt: at, updatedAt: at }] };
      if (path === "/decision-queue") return { decisions: answered ? [] : [{ kind: "team", key: `team:${TEAM_A}:decision:d1`, since: at, origin: { id: TEAM_A, title: "Run Draft the parser", projectId: "repo-1" }, answerPath: `/teams/${TEAM_A}/answer/d1`, revision: 3, decision }] };
      if (path !== `/teams/${TEAM_A}`) return undefined;
      return answered ? new Promise((_, reject) => { fails.push(reject); }) : { ...team(TEAM_A, "Draft the parser", "running"), decisions: [decision] };
    },
    post: () => { answered = true; return {}; },
  });
  await waitForCondition(() => ui.state().board.snapshot.items.length === 1 && ui.state().decisions.decisions.length === 1);
  ui.send("\r");
  await ui.shows("DECISIONS FOR YOU (1): Which store?", "[a] Answer inline", "implementing");
  ui.send("a");
  await ui.shows("Inline Decision", "SQLite");
  ui.send("1");
  ui.send("\r");
  await ui.shows("Answer submitted.", "Run Draft the parser", "status unknown");
  assert.ok(!/Which store|Answer inline|implementing|BUILD/i.test(ui.screen()), ui.screen());
  await waitForCondition(() => fails.length === 1);
  fails[0]!(refused);
  await ui.shows("Could not load the team: Host returned HTTP 503. The host is busy.", "status unknown");
  assert.ok(!/Which store|Answer inline|implementing|BUILD/i.test(ui.screen()), ui.screen());
});

test("a viewer's device asks for no permission data and names the roles that can read it", async t => {
  const ui = await open(t, { role: "viewer" });
  await ui.system("permissions", "p");
  await ui.shows("Needs an owner or controller device.");
  assert.equal(ui.reads("/permissions/status") + ui.reads("/permissions/log?limit=100"), 0);
});

test("the raised filter shows the requests the journal recorded as raised", async t => {
  const row = (id: string, raised: boolean, verdict: string, extra: object = {}) => ({
    id, at: "2026-12-16T00:00:00Z", workspaceId: "w1", workspaceName: "Alpha", sessionId: "sess-1", provider: "codex",
    action: { tool: "shell", summary: `run ${id}` }, verdict, raised, marks: [], ...extra,
  });
  const ui = await open(t, {
    get: path => path === "/permissions/log?limit=100" ? {
      entries: [row("reviewed-allow", true, "allow"), row("busy-session", false, "allow", { rateFlagged: true }), row("asked-owner", true, "owner", { interruptClass: "production-deploy" })],
    } : undefined,
  });
  await ui.system("permissions", "p");
  await ui.shows("run reviewed-allow", "run busy-session", "run asked-owner");
  ui.send("p");
  await ui.shows('None of the latest 3 decisions match filter "rejected".');
  ui.send("p");
  await ui.shows("filter:raised", "run reviewed-allow", "run asked-owner");
  assert.ok(!ui.screen().includes("run busy-session"));
});

test("a slash command from another workspace loads only the tab it names", async t => {
  const ui = await open(t, { get: () => undefined });
  await ui.system("permissions", "p");
  await waitForCondition(() => ui.reads("/permissions/status") === 1);
  ui.send("\x1b[49;5u");
  await waitForCondition(() => ui.state().activeWorkspace === "board");
  ui.send("/usage\r");
  await waitForCondition(() => ui.reads("/usage") === 1);
  assert.equal(ui.reads("/permissions/status"), 1);
});

test("a session that cannot load invents nothing, and one that loads shows its own details and files", async t => {
  let down = true;
  const ui = await open(t, {
    view: { kind: "session", sessionId: "elsewhere", tab: "files" },
    get: path => {
      if (path === "/sessions" || (down && path === "/sessions/elsewhere")) throw refused;
      if (path === "/sessions/elsewhere") return { id: "elsewhere", title: "Release notes", provider: "codex", projectId: "repo-9", status: "exited" };
      return path === "/projects/repo-9/files?limit=200" ? { entries: [{ path: "NOTES.md", kind: "file", size: 12 }], total: 1 } : undefined;
    },
  });
  await ui.shows("Could not load the session: Host returned HTTP 503. The host is busy.", "Session details: Not loaded.");
  assert.ok(!/running|claude|lease|FILES \(/.test(ui.screen()), "nothing guesses the provider, the state, the lease or a file count");
  down = false;
  await rested();
  ui.emit({ topic: "decisions", data: [] });
  await ui.shows("Release notes", "codex", "exited", "project repo-9", "FILES (1)", "NOTES.md (12 B)");
});

test("the session header shows who holds control from the list and from the session itself", async t => {
  for (const [control, lease] of [[{ id: "lease-1", label: "Pocket phone", expiresAt: 4_000_000_000_000 }, "lease:Pocket phone"], [null, "lease:unclaimed"], [undefined, "lease:unknown"]] as const) {
    for (const listed of [true, false]) {
      const row = { ...SESSION, control };
      const ui = await open(t, {
        view: { kind: "session", sessionId: SESSION.id, tab: "files" },
        get: path => {
          if (path === "/sessions") return { sessions: listed ? [row] : [] };
          if (path !== `/sessions/${SESSION.id}`) return undefined;
          if (listed) throw refused;
          return row;
        },
      });
      await ui.shows("Shell worker", `project repo-1 · cloud · ${lease}`);
    }
  }
});

test("Usage lists a project whose sessions were never measured", async t => {
  const project = (name: string, month: object) => ({ id: name, name, month: { usd: 0, unpriced: 0, unmeasured: 0, partial: 0, ...month } });
  const ui = await open(t, {
    get: path => path.startsWith("/usage/projects?") ? { projects: [
      project("lexer", { unmeasured: 4 }), project("parser", { usd: 33.1, unmeasured: 1, partial: 2 }), project("printer", { usd: 5 }), project("archive", {}),
    ] } : undefined,
  });
  await ui.system("usage", "u");
  await ui.shows("≥ $33.10 · 1 session unmeasured · 2 sessions partly measured", "— · 4 sessions unmeasured");
  assert.match(ui.screen(), /printer +\$5\.00 /);
  assert.ok(!ui.screen().includes("archive"));
});

test("team usage that was never measured is not zero dollars", async t => {
  let change = {};
  const ui = await open(t, {
    view: { kind: "team", teamId: TEAM_A, tab: "checks" },
    get: path => path === `/teams/${TEAM_A}` ? { ...team(TEAM_A, "Draft the parser", "running"), ...change } : undefined,
  });
  await ui.shows("Total: — tok · — · 4 agents unmeasured", "Lead the run · — tok · —");
  assert.ok(!ui.screen().includes("$0.00"));
  change = {
    usage: { total: usage(2, 3, 1500), unmeasuredMembers: 1, partialMembers: 2 },
    members: [{ ...team(TEAM_A, "", "").members[0], usage: { ...usage(2, 3, 1500), coverage: "partial" } }],
  };
  await rested();
  ui.emit({ topic: "teams", data: [] });
  await ui.shows("Total: 1.5K tok · ≥ $2.00 · 1 agent unmeasured · 2 agents partly measured", "Lead the run · 1.5K tok · ≥ $2.00 · partly measured");
});
