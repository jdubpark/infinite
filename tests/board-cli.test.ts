import assert from "node:assert/strict";
import test from "node:test";
import {
  appendBoardComposer, answerPinnedDecision, boardItemIdentity, boardLines, handleBoardClientCommand,
  createBoardInputParser, MissionSubmitter, orderedBoardItems, type PinnedAnswer,
  projectsLines, reconcileBoardCursor, resolveMissionProject, runBoard,
} from "../packages/host/src/board-cli.js";
import type { Board, Mission } from "../packages/host/src/mission-types.js";
import type { ProjectGroup, ProjectGroupCheckout, ProjectGroupList, ProjectGroupRepo } from "../packages/host/src/project-group-types.js";

const checkout = (projectId: string, name: string, primary = true): ProjectGroupCheckout => ({
  projectId, name, path: `/home/dev/projects/${projectId}`, primary, teamReady: primary,
});
const repository = (name: string, checkouts: ProjectGroupCheckout[]): ProjectGroupRepo => {
  const primary = checkouts.find(item => item.primary) ?? checkouts[0]!;
  return { projectId: primary.projectId, name, path: primary.path, checkouts };
};
const group = (
  id: string, name: string, repos: ProjectGroupRepo[], options: { kind?: ProjectGroup["kind"]; hidden?: boolean; revision?: number } = {},
): ProjectGroup => {
  const kind = options.kind ?? "owner";
  return {
    id, name, kind, hidden: options.hidden ?? false, repos, implicit: kind === "implicit", revision: options.revision ?? 1,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
};
const project = (id: string, name: string, implicit = false): ProjectGroup => group(
  id, name, [repository(`${name} repo`, [checkout(implicit ? id : `${id}-repo`, `${name} repo`)])], { kind: implicit ? "implicit" : "owner" },
);
const product = group("product", "Product", [repository("Product repo", [
  checkout("product-repo", "Product repo"), checkout("product-codex", "Product codex", false),
])]);
const projects: ProjectGroupList = { groups: [product, project("docs", "Docs", true)], suggestions: [] };
const board: Board = { items: [
  { kind: "mission", id: "m1", title: "A long mission title that should be shortened", groupId: "product", projectName: "Product", column: "needs-input", status: "needs-input", detail: "Waiting for a decision", createdAt: "2026-10-19T00:00:00.000Z", updatedAt: "2026-10-19T00:00:00.000Z", subtasks: { total: 3, running: 1, done: 1 } },
  { kind: "team", id: "t1", title: "Implement feature", groupId: "docs", projectName: "Docs", column: "working", status: "working", detail: "Writing code", createdAt: "2026-10-19T00:00:00.000Z", updatedAt: "2026-10-19T00:00:00.000Z" },
  { kind: "mission", id: "m2", title: "Review change", groupId: "product", projectName: "Product", column: "review", status: "ready-for-review", detail: "Finished", createdAt: "2026-10-19T00:00:00.000Z", updatedAt: "2026-10-19T00:00:00.000Z" },
  { kind: "team", id: "t2", title: "Merged work", groupId: "docs", projectName: "Docs", column: "ended", status: "merged", detail: "Merged", createdAt: "2026-10-19T00:00:00.000Z", updatedAt: "2026-10-19T00:00:00.000Z" },
] };

const plain = (lines: string[]) => lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");

test("board rendering groups columns, collapses ended rows, and shows the targeted composer", () => {
  const output = plain(boardLines(board, projects.groups, 0, "product", "", 80, Date.parse("2026-10-19T00:00:00.000Z")));
  assert.ok(output.indexOf("Needs input") < output.indexOf("Working"));
  assert.ok(output.indexOf("Working") < output.indexOf("Ready for review"));
  assert.match(output, /Ended 1 \(collapsed\)/);
  assert.match(output, /Project: Product/);
  assert.match(output, /❯ describe a task for a new mission/);
  assert.match(output, /Waiting for a …/);
});

test("mission rows show dim subtask progress and align ages to the terminal edge", () => {
  const width = 48;
  const rendered = boardLines(board, projects.groups, 0, "product", "", width, Date.parse("2026-10-19T00:00:00.000Z"));
  const output = plain(rendered);
  assert.ok(rendered.some(line => line.includes("\x1b[2m1/3\x1b[0m")));

  const rows = output.split("\n").filter(line => /A long mission|Implement feature|Review change/.test(line));
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.length, width);
    assert.ok(row.endsWith("now"));
  }
  assert.match(rows[0]!, /1\/3/);
  assert.doesNotMatch(rows[1]!, /\d+\/\d+/);
});

test("board rendering truncates rows at narrow widths and handles empty sections", () => {
  const onlyWorking: Board = { items: board.items.filter(item => item.column === "working") };
  const output = plain(boardLines(onlyWorking, projects.groups, 0, "docs", "Draft", 28, Date.parse("2026-10-19T00:00:00.000Z")));
  const row = output.split("\n").find(line => line.includes("Implement"));
  assert.ok(row);
  assert.equal(row.length, 28);
  assert.ok(row.endsWith("now"));
  assert.match(row, /…/);
  assert.equal((output.match(/Nothing here/g) ?? []).length, 2);
  assert.match(output, /Ended 0 \(collapsed\)/);
  assert.match(output, /❯ Draft/);
  assert.match(output, /Project: Docs/);
});

test("mission project resolves through the current Git-root binding", () => {
  let boundDirectory = "";
  const selected = resolveMissionProject(projects, undefined, "/checkout/repo", directory => {
    boundDirectory = directory;
    return "product-repo";
  });
  assert.equal(boundDirectory, "/checkout/repo");
  assert.equal(selected.group.id, "product");
  assert.equal(selected.checkout, "product-repo");
  assert.equal(resolveMissionProject(projects, "docs", "/unused", () => undefined).group.implicit, true);
  assert.throws(() => resolveMissionProject(projects, undefined, "/checkout/unbound", () => undefined), /No repository project is bound/);
  for (const empty of ["", " "]) assert.throws(() => resolveMissionProject(projects, empty, "/checkout/repo", () => "product-repo"), /project ID is empty/);
});

test("mission project resolves a non-primary checkout to its group and that checkout", () => {
  assert.deepEqual(resolveMissionProject(projects, "product", "/unused", () => undefined), { group: product });
  assert.deepEqual(resolveMissionProject(projects, "product-codex", "/unused", () => undefined), { group: product, checkout: "product-codex" });
  const bound = resolveMissionProject(projects, undefined, "/checkout/codex", () => "product-codex");
  assert.deepEqual(bound, { group: product, checkout: "product-codex" });
  assert.throws(() => resolveMissionProject(projects, "missing-checkout", "/unused", () => undefined), /Unknown project ID: missing-checkout/);
});

const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
  const log = console.log;
  console.log = () => {};
  try { return await run(); } finally { console.log = log; }
};
const config = { origin: "https://host.example.test", token: "test-token" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("mission progress resumes at the supplied cursor and prints the next cursor for automation", async () => {
  const paths: string[] = [];
  const lines: string[] = [];
  const page = { cursor: "next-cursor", observations: [], resync: { required: true, reason: "host-restarted" }, snapshot: {
    mission: { id: "m1", title: "Repair", revision: 2, status: "running" }, subtasks: [],
  } };
  const api = { json: async (path: string, body?: unknown) => { assert.equal(body, undefined); paths.push(path); return page; } };
  const log = console.log;
  console.log = (value: string) => { lines.push(value); };
  try {
    await handleBoardClientCommand("mission", ["progress", "m1"], { "--after": "old/cursor", "--json": true }, config, api as never, "/unused");
    assert.deepEqual(JSON.parse(lines[0]!), page);
    await handleBoardClientCommand("mission", ["progress", "m1"], {}, config, api as never, "/unused");
  } finally { console.log = log; }
  assert.deepEqual(paths, ["/missions/m1/progress?cursor=old%2Fcursor", "/missions/m1/progress"]);
  assert.match(lines[1]!, /host-restarted/);
  assert.match(lines[1]!, /next-cursor/);
});

test("start posts the group alone for a group id and the checkout for a checkout id", async () => {
  for (const [flag, expected] of [
    ["product", { groupId: "product", objective: "ship it" }],
    ["product-codex", { groupId: "product", objective: "ship it", checkouts: ["product-codex"] }],
  ] as const) {
    const calls: { path: string; body?: unknown }[] = [];
    const api = {
      json: async (path: string, body?: unknown) => {
        calls.push({ path, body });
        return path === "/project-groups" ? projects : { id: "mission-9", title: "Mission", groupName: "Product" };
      },
    };
    await quietly(() => handleBoardClientCommand("start", ["ship", "it"], { "--project": flag }, config, api as never, "/unused/config.json"));
    const posted = calls.find(call => call.path === "/missions")!.body as { requestId: string };
    assert.match(posted.requestId, uuid);
    const { requestId: _requestId, ...rest } = posted;
    assert.deepEqual(rest, expected);
  }
});

test("a mission's time limit takes whole minutes, and an extension prints the time that is left", async () => {
  const posted: unknown[] = [], said: string[] = [], log = console.log;
  const mission = { id: "m1", revision: 4, deadlineAt: "2026-10-19T05:00:00.000Z", clockStoppedAt: undefined as string | undefined };
  const api = { json: async (_path: string, body?: unknown) => { if (body !== undefined) posted.push(body); return mission; } };
  const command = (name: "start" | "mission", positional: string[], options: Record<string, string> = {}) =>
    handleBoardClientCommand(name, positional, options, config, api as never, "/unused/config.json");
  console.log = (line: string) => { said.push(line); };
  try {
    await command("mission", ["extend", "m1", "45"]);
    mission.clockStoppedAt = "2026-10-19T03:29:30.000Z";
    await command("mission", ["extend", "m1", "45"]);
  } finally { console.log = log; }
  assert.deepEqual(said, ["Mission m1 now stops at 2026-10-19T05:00:00.000Z.", "Mission m1 has 90 minutes left. Its clock is stopped while it waits."]);
  for (const minutes of ["4", "1441", "7.5", "soon"]) {
    await assert.rejects(command("start", ["ship it"], { "--project": "product", "--minutes": minutes }), /whole number from 5 to 1440/);
    await assert.rejects(command("mission", ["extend", "m1", minutes]), /whole number from 5 to 1440/);
  }
  await assert.rejects(command("mission", ["extend", "m1"]), /Usage: infinite mission extend ID MINUTES/);
  for (const extra of ["--request-id", "--revision", "--json"]) {
    await assert.rejects(command("start", ["ship it"], { "--project": "product", [extra]: "3" }), new RegExp(`^Error: ${extra} does not apply here\\. Usage: infinite start`));
    for (const action of [["extend", "m1", "15"], ["steer", "m1", "Check"], ["answer", "m1", "d1", "Yes"], ["cancel", "m1"]])
      await assert.rejects(command("mission", action, { [extra]: "3" }), new RegExp(`^Error: ${extra} does not apply here\\. Usage: infinite mission`));
  }
  assert.equal(posted.length, 2, "a refused command changes nothing");
});

test("projects lists checkouts, primary marks, sync summaries, hidden groups, and suggestions", () => {
  const sample = group("sample", "sample", [repository("sample", [
    checkout("sample-main", "Infinite main"), checkout("sample-codex", "Infinite codex", false),
  ])]);
  const archive = group("archive", "Archive", [repository("Archive repo", [checkout("archive-repo", "Archive repo")])], { hidden: true });
  const list: ProjectGroupList = {
    groups: [sample, project("docs", "Docs", true), archive],
    suggestions: [{ name: "sample suite", repos: ["sample-main", "docs"], groupIds: ["sample", "docs"], reason: "shared-parent" }],
  };
  const lines = projectsLines(list, id => id === "sample-main" ? "synced now" : undefined);
  assert.deepEqual(lines, [
    "sample  sample",
    "  sample  (2 checkouts)",
    "    sample-main  Infinite main  · primary  · synced now",
    "    sample-codex  Infinite codex",
    "docs  Docs  (single-repo)",
    "  docs  Docs repo",
    "",
    "Hidden",
    "archive  Archive",
    "  archive-repo  Archive repo",
    "",
    "Suggested groups (accept with the command shown):",
    "sample suite  (shared-parent)",
    "  infinite projects group 'sample suite' 'sample-main' 'docs'",
  ]);
  assert.deepEqual(projectsLines({ groups: [], suggestions: [] }), ["No projects are enrolled."]);
});

test("projects subcommands read the revision and send one PUT with the requested change", async () => {
  const sample = group("sample", "Sample", [repository("sample", [
    checkout("sample-main", "Infinite main"), checkout("sample-codex", "Infinite codex", false),
  ])], { revision: 3 });
  const runVerb = async (positional: string[]) => {
    const calls: { path: string; body?: unknown; method?: string }[] = [];
    const api = {
      json: async (path: string, body?: unknown, _signal?: unknown, _headers?: unknown, method?: string) => {
        calls.push({ path, body, method });
        return sample;
      },
    };
    await quietly(() => handleBoardClientCommand("projects", positional, {}, config, api as never, "/unused/config.json"));
    return calls;
  };
  const expectPut = (calls: { path: string; body?: unknown; method?: string }[], change: Record<string, unknown>) => {
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], { path: "/project-groups/sample", body: undefined, method: undefined });
    assert.equal(calls[1]!.path, "/project-groups/sample");
    assert.equal(calls[1]!.method, "PUT");
    const { requestId, ...rest } = calls[1]!.body as { requestId: string };
    assert.match(requestId, uuid);
    assert.deepEqual(rest, { revision: 3, ...change });
  };
  expectPut(await runVerb(["rename", "sample", "Sample product"]), { name: "Sample product" });
  expectPut(await runVerb(["hide", "sample"]), { hidden: true });
  expectPut(await runVerb(["show", "sample"]), { hidden: false });
  expectPut(await runVerb(["primary", "sample", "sample-codex"]), { primary: ["sample-codex"] });

  const groupCalls: { path: string; body?: unknown; method?: string }[] = [];
  await quietly(() => handleBoardClientCommand("projects", ["group", "Sample", "sample-main", "sample-codex"], {}, config, {
    json: async (path: string, body?: unknown, _signal?: unknown, _headers?: unknown, method?: string) => {
      groupCalls.push({ path, body, method });
      return sample;
    },
  } as never, "/unused/config.json"));
  assert.equal(groupCalls[0]!.path, "/project-groups");
  assert.equal(groupCalls[0]!.method, undefined);
  const { requestId: groupRequestId, ...groupBody } = groupCalls[0]!.body as { requestId: string };
  assert.match(groupRequestId, uuid);
  assert.deepEqual(groupBody, { name: "Sample", repos: ["sample-main", "sample-codex"] });

  const usage = "Usage: infinite projects [group NAME REPO_ID... | rename ID NAME | hide ID | show ID | primary ID CHECKOUT_ID]";
  const failing = { json: async () => { throw new Error("should not be called"); } } as never;
  for (const positional of [["rename", "sample"], ["hide"], ["show", "sample", "extra"], ["primary", "sample"], ["group", "Only"], ["unknown"]]) {
    await assert.rejects(handleBoardClientCommand("projects", positional, {}, config, failing, "/unused/config.json"), { message: usage });
  }
});

test("mission submission retries the same request after an uncertain response and ignores a double submit", async () => {
  const calls: { path: string; body: unknown }[] = [];
  let resolveFirst!: (value: Mission) => void;
  const accepted = { id: "mission-1" } as Mission;
  const api = {
    json: async (path: string, body?: unknown) => {
      calls.push({ path, body });
      if (calls.length === 1) return await new Promise<Mission>(resolve => { resolveFirst = resolve; });
      return accepted;
    },
  };
  const submitter = new MissionSubmitter(api as never);
  const first = submitter.submit("product", "Fix the board");
  assert.deepEqual(await submitter.submit("product", "Fix the board"), { kind: "in-flight" });
  assert.equal(calls.length, 1);
  resolveFirst(accepted);
  assert.deepEqual(await first, { kind: "started", mission: accepted });

  const retryCalls: { path: string; body: unknown }[] = [];
  let attempt = 0;
  const retryApi = {
    json: async (path: string, body?: unknown) => {
      retryCalls.push({ path, body });
      if (attempt++ === 0) throw Object.assign(new Error("socket closed"), { status: 503 });
      return accepted;
    },
  };
  const retry = new MissionSubmitter(retryApi as never);
  assert.deepEqual(await retry.submit("product", "Fix the board"), { kind: "uncertain" });
  assert.equal(retry.hasPending, true);
  assert.deepEqual(await retry.submit("product", "Different composer text"), { kind: "started", mission: accepted });
  assert.deepEqual(retryCalls[1], retryCalls[0]);
  assert.equal((retryCalls[0]!.body as { requestId: string }).requestId, (retryCalls[1]!.body as { requestId: string }).requestId);
  assert.equal(retry.hasPending, false);

  const refusal = new MissionSubmitter({ json: async (_path: string, body?: unknown) => {
    assert.equal((body as { objective: string }).objective, "Invalid request");
    throw Object.assign(new Error("Validation refused"), { status: 422 });
  } } as never);
  assert.deepEqual(await refusal.submit("product", "Invalid request"), { kind: "refused", message: "Validation refused" });
  assert.equal(refusal.hasPending, false);
});

const mission = (revision: number, decisions: Mission["decisions"]): Mission => ({
  id: "mission-1", groupId: "product", groupName: "Product", repoProjectIds: ["product-repo"],
  title: "A mission", objective: "Do work", maxSubtasks: 8, maxMinutes: 240,
  deadlineAt: "2026-10-20T00:00:00.000Z", revision, status: "needs-input",
  createdAt: "2026-10-19T00:00:00.000Z", updatedAt: "2026-10-19T00:00:00.000Z",
  lineup: {} as Mission["lineup"], subtasks: [], decisions, steering: [], events: [],
});
const decision = (id: string, answer?: string): Mission["decisions"][number] => ({
  id, question: `Question ${id}`, options: [], createdAt: "2026-10-19T00:00:00.000Z", ...(answer ? { answer } : {}),
});

test("answer submission stays pinned to the decision and revision observed when answer mode starts", async () => {
  const pin: PinnedAnswer = { kind: "mission", id: "mission-1", decisionId: "decision-a", revision: 7 };
  const calls: { path: string; body?: unknown }[] = [];
  const latest = mission(9, [decision("decision-b"), decision("decision-a")]);
  const api = {
    json: async (path: string, body?: unknown) => {
      calls.push({ path, body });
      return path === "/missions/mission-1" ? latest : undefined;
    },
  };
  assert.equal(await answerPinnedDecision(api as never, pin, "My answer"), "answered");
  assert.deepEqual(calls[1], {
    path: "/missions/mission-1/answer/decision-a",
    body: { requestId: (calls[1]!.body as { requestId: string }).requestId, revision: 7, text: "My answer" },
  });
  assert.equal(typeof (calls[1]!.body as { requestId: string }).requestId, "string");

  const staleApi = { json: async (path: string) => path === "/missions/mission-1" ? mission(10, [decision("decision-a", "already answered")]) : undefined };
  assert.equal(await answerPinnedDecision(staleApi as never, pin, "Too late"), "stale");
  const changedRowCalls: string[] = [];
  const changedRowApi = { json: async (path: string) => { changedRowCalls.push(path); return latest; } };
  assert.equal(await answerPinnedDecision(changedRowApi as never, pin, "Moved", () => false), "stale");
  assert.deepEqual(changedRowCalls, ["/missions/mission-1"]);
});

test("selection follows its item across board reordering and uses rendered section order", () => {
  const first: Board = { items: [board.items[1]!, board.items[0]!, { ...board.items[0]!, id: "m3", title: "Another mission" }] };
  const rows = orderedBoardItems(first);
  const selected = rows[1]!;
  assert.equal(selected.id, "m3");
  const reordered: Board = { items: [first.items[2]!, first.items[0]!, first.items[1]!] };
  const cursor = reconcileBoardCursor(reordered, selected, 1);
  assert.equal(boardItemIdentity(orderedBoardItems(reordered)[cursor]), "mission:m3");
  const rendered = boardLines(reordered, projects.groups, cursor, "product", "", 48, Date.parse("2026-10-19T00:00:00.000Z"));
  assert.ok(rendered.some(line => line.startsWith("\x1b[7m") && line.includes("Another mission")));
});

test("pasted input chunks append printable text and turn embedded newlines into spaces", () => {
  const tokens = createBoardInputParser()("\u001b[200~first line\r\nsecond line\u001b[201~");
  assert.deepEqual(tokens, [{ type: "text", text: "first line second line", pasted: true }]);
  const composer = tokens.reduce((value, token) => token.type === "text" ? appendBoardComposer(value, token.text) : value, "");
  assert.equal(composer, "first line second line");
  assert.deepEqual(createBoardInputParser()("\u001b[Axyz"), [
    { type: "key", key: "up" }, { type: "text", text: "xyz", pasted: false },
  ]);
  assert.deepEqual(createBoardInputParser()("\u001b[200~q\u001b[201~"), [{ type: "text", text: "q", pasted: true }]);

  const parse = createBoardInputParser();
  assert.deepEqual(parse("\u001b[200~first"), [{ type: "text", text: "first", pasted: true }]);
  assert.deepEqual(parse("\r"), [{ type: "text", text: " ", pasted: true }]);
  assert.deepEqual(parse("second\u001b[201~"), [{ type: "text", text: "second", pasted: true }]);
  assert.deepEqual(parse("\u001b["), []);
  assert.deepEqual(parse("A"), [{ type: "key", key: "up" }]);
});

function overrideBoardProp(target: object, key: string, value: unknown): () => void {
  const saved = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (saved) Object.defineProperty(target, key, saved);
    else delete (target as Record<string, unknown>)[key];
  };
}

function withBoardTty(tty: boolean): () => void {
  const stdout = process.stdout;
  const stdin = process.stdin;
  const restorers = [
    overrideBoardProp(stdout, "isTTY", tty),
    overrideBoardProp(stdout, "columns", 100),
    overrideBoardProp(stdin, "isTTY", tty),
    overrideBoardProp(stdin, "setRawMode", () => stdin),
    overrideBoardProp(stdin, "setEncoding", () => stdin),
    overrideBoardProp(stdin, "resume", () => stdin),
    overrideBoardProp(stdin, "pause", () => stdin),
  ];
  return () => {
    for (const restore of restorers.reverse()) restore();
  };
}

async function waitUntil(check: () => boolean, description: string, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

test("runBoard survives a 503 poll tick in TTY mode, recovers on the next tick, and rethrows in non-TTY mode", async () => {
  const out: string[] = [];
  let restore = withBoardTty(false);
  try {
    await assert.rejects(
      runBoard(
        {
          json: async (path: string) => {
            if (path === "/project-groups") return projects;
            throw Object.assign(new Error("Service Unavailable"), { status: 503 });
          },
        } as never,
        config,
        "/unused",
        {},
        { write: chunk => out.push(chunk) },
      ),
      { message: "Service Unavailable" },
    );
  } finally {
    restore();
  }

  const ttyOut: string[] = [];
  let pollCount = 0;
  restore = withBoardTty(true);
  let boardDone: Promise<void> | null = null;
  try {
    const recoveredBoard: Board = {
      items: [{ ...board.items[0]!, title: "Recovered mission title" }],
    };
    boardDone = runBoard(
      {
        json: async (path: string) => {
          if (path === "/project-groups") return projects;
          if (path === "/board") {
            pollCount += 1;
            if (pollCount === 1) return board;
            if (pollCount === 2) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
            return recoveredBoard;
          }
          throw new Error(`Unexpected path: ${path}`);
        },
      } as never,
      config,
      "/unused",
      {},
      { pollIntervalMs: 15, write: chunk => ttyOut.push(chunk.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")) },
    );
    const latest = () => ttyOut[ttyOut.length - 1] ?? "";
    await waitUntil(() => ttyOut.some(chunk => chunk.includes("Update failed: Service Unavailable. Showing last received board.") && chunk.includes("A long mission")), "503 poll failure notice preserving last board");
    await waitUntil(() => latest().includes("Recovered mission title") && !latest().includes("Update failed:"), "recovery on subsequent poll tick");
    process.stdin.emit("data", "q");
    await boardDone;
  } finally {
    process.stdin.emit("data", "\u0003");
    if (boardDone) await boardDone.catch(() => {});
    restore();
  }
});

test("runBoard answer submission reuses requestId across a 503 retry and ignores double-Enter while in flight", async () => {
  const frames: string[] = [];
  const restore = withBoardTty(true);
  let boardDone: Promise<void> | null = null;
  const openMission = { ...mission(7, [decision("dec-1")]), id: "m1" };
  const postRequestIds: string[] = [];
  let postAttempt = 0;
  let releaseInFlight!: () => void;
  let inFlightStarted!: () => void;
  const inFlightReady = new Promise<void>(resolve => { inFlightStarted = resolve; });

  try {
    boardDone = runBoard(
      {
        json: async (path: string, body?: unknown) => {
          if (path === "/project-groups") return projects;
          if (path === "/board") return { items: [{ ...board.items[0]!, decision: { id: "dec-1", revision: 7 } }] };
          if (path === "/missions/m1") return openMission;
          if (path === "/missions/m1/answer/dec-1") {
            postRequestIds.push((body as { requestId: string }).requestId);
            postAttempt += 1;
            if (postAttempt === 1) throw Object.assign(new Error("Temporary outage"), { status: 503 });
            inFlightStarted();
            await new Promise<void>(resolve => { releaseInFlight = resolve; });
            return openMission;
          }
          throw new Error(`Unexpected path: ${path}`);
        },
      } as never,
      config,
      "/unused",
      {},
      { pollIntervalMs: 50, write: chunk => frames.push(chunk.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")) },
    );

    const latest = () => frames[frames.length - 1] ?? "";
    await waitUntil(() => latest().includes("A long mission"), "initial board rendered");

    process.stdin.emit("data", "a");
    await waitUntil(() => latest().includes("Type your answer for the selected row, then press Enter."), "answer mode active");

    process.stdin.emit("data", "Ship now");
    process.stdin.emit("data", "\r");
    await waitUntil(() => latest().includes("Temporary outage"), "first answer attempt failed with 503");
    assert.equal(postRequestIds.length, 1);

    process.stdin.emit("data", "\r");
    await inFlightReady;
    process.stdin.emit("data", "\r");
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(postRequestIds.length, 2);
    assert.equal(postRequestIds[1], postRequestIds[0]);

    releaseInFlight();
    await waitUntil(() => latest().includes("Answer submitted."), "answer accepted on retry");

    process.stdin.emit("data", "q");
    await boardDone;
  } finally {
    process.stdin.emit("data", "\u0003");
    if (boardDone) await boardDone.catch(() => {});
    restore();
  }
});

type TeamQuestions = { id: string; revision: number; decisions: { id: string; revision: number; answer?: string }[] };
type TeamPost = { path: string; requestId: string; revision: number; text?: string; objective?: string };
type BoardHost = { rows: Board["items"]; post?: number; board?: number };
type BoardView = { latest(): string; key(text: string): void; enter(): void; posts: TeamPost[]; host: BoardHost; done: Promise<void> };
const asks = (id: string, revision: number, answer?: string) => ({ id, revision, ...(answer ? { answer } : {}) });
const teamRow = board.items[1]!, missionRow = board.items[0]!;
const pause = () => new Promise(resolve => setTimeout(resolve, 30));

async function onBoard(owners: TeamQuestions[], rows: Board["items"], pollIntervalMs: number, drive: (view: BoardView) => Promise<void>, withoutField = false) {
  const frames: string[] = [], posts: TeamPost[] = [], host: BoardHost = { rows };
  const restore = withBoardTty(true);
  const key = (text: string) => { process.stdin.emit("data", text); };
  const shown = (row: Board["items"][number]): Board["items"][number] => {
    const owner = owners.find(item => item.id === row.id);
    const open = owner?.decisions.find(item => !item.answer && (row.kind === "mission" || item.revision === owner.revision));
    return { ...row, detail: open ? `Asks ${open.id}` : row.detail, ...(withoutField ? {} : { decision: open ? { id: open.id, revision: owner!.revision } : null }) };
  };
  const done = runBoard({
    json: async (path: string, body?: TeamPost) => {
      if (path === "/project-groups") return projects;
      if (path === "/board") {
        if (host.board) throw Object.assign(new Error("No board"), { status: host.board });
        return { items: host.rows.map(shown) };
      }
      const owner = owners.find(item => path === `/teams/${item.id}` || path === `/missions/${item.id}`);
      if (owner) { await pause(); return structuredClone(owner); }
      if (!body) throw new Error(`Unexpected path: ${path}`);
      const { requestId, revision, text, objective } = body;
      posts.push({ path, requestId, revision, ...(text ? { text } : {}), ...(objective ? { objective } : {}) });
      if (host.post) throw Object.assign(new Error("Temporary outage"), { status: host.post });
      return {};
    },
  } as never, config, "/unused", {}, { pollIntervalMs, write: chunk => frames.push(chunk.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")) });
  const latest = () => frames.at(-1) ?? "";
  try {
    await waitUntil(() => latest().includes("Ended"), "initial board rendered");
    await drive({ latest, key, enter: () => key("\r"), posts, host, done });
  } finally {
    key("\u0003");
    await done.catch(() => {});
    restore();
  }
}

const withTeamAnswer = (team: TeamQuestions, pollIntervalMs: number, drive: (view: BoardView) => Promise<void>, row = teamRow) =>
  onBoard([team], [row], pollIntervalMs, async view => { view.key("a"); view.key("Ship now"); await drive(view); });
const settled = /The selected decision changed|Answer submitted/;

for (const [change, after] of [
  ["its question is answered elsewhere and the team asks the next one", { revision: 3, decisions: [asks("first", 3, "elsewhere"), asks("second", 3)] }],
  ["the team is steered to a new revision", { revision: 4, decisions: [asks("first", 3)] }],
] as const) test(`a team answer is not sent when ${change} while the owner types`, async () => {
  const team: TeamQuestions = { id: "t1", revision: 3, decisions: [asks("first", 3)] };
  await withTeamAnswer(team, 60_000, async ({ latest, enter, posts }) => {
    Object.assign(team, structuredClone(after));
    enter();
    await waitUntil(() => settled.test(latest()), "the board to settle the answer");
    assert.deepEqual(posts, []);
    assert.match(latest(), /The selected decision changed/);
  });
});

test("the board drops a team answer on its next update once the question is answered elsewhere", async () => {
  const team: TeamQuestions = { id: "t1", revision: 3, decisions: [asks("first", 3)] };
  await withTeamAnswer(team, 15, async ({ latest, posts }) => {
    team.decisions = [asks("first", 3, "elsewhere"), asks("second", 3)];
    await waitUntil(() => latest().includes("The selected decision changed"), "the review notice");
    assert.deepEqual(posts, []);
  });
});

test("the retry of a failed team answer does not reach the question that came after it", async () => {
  const team: TeamQuestions = { id: "t1", revision: 3, decisions: [asks("first", 3)] };
  await withTeamAnswer(team, 60_000, async ({ latest, enter, posts, host }) => {
    host.post = 503;
    enter();
    await waitUntil(() => latest().includes("Temporary outage"), "the first attempt to fail");
    team.decisions = [asks("first", 3, "elsewhere"), asks("second", 3)];
    host.post = undefined;
    enter();
    await waitUntil(() => settled.test(latest()), "the board to settle the retry");
    assert.deepEqual(posts.map(post => post.path), ["/teams/t1/decisions/first/answer"]);
  });
});

test("a team answer goes to the question of the current revision, and its retry repeats the same request", async () => {
  const team: TeamQuestions = { id: "t1", revision: 3, decisions: [asks("left-open-before-steering", 2), asks("current", 3)] };
  await withTeamAnswer(team, 60_000, async ({ latest, enter, posts, host }) => {
    host.post = 503;
    enter();
    await waitUntil(() => latest().includes("Temporary outage"), "the first attempt to fail");
    host.post = undefined;
    enter();
    await waitUntil(() => latest().includes("Answer submitted."), "the retry to be accepted");
    const sent = { path: "/teams/t1/decisions/current/answer", requestId: posts[0]!.requestId, revision: 3, text: "Ship now" };
    assert.deepEqual(posts, [sent, sent]);
  });
});

for (const [owner, row, id, pollIntervalMs] of [
  ["team", teamRow, "t1", 15], ["mission", missionRow, "m1", 60_000],
] as const) test(`the rest of a ${owner} answer that the board dropped does not start a mission`, async () => {
  const asked: TeamQuestions = { id, revision: 3, decisions: [asks("first", 3)] };
  await withTeamAnswer(asked, pollIntervalMs, async ({ latest, key, enter, posts }) => {
    asked.decisions = [asks("first", 3, "elsewhere")];
    if (owner === "mission") enter();
    await waitUntil(() => latest().includes("The selected decision changed"), "the review notice");
    for (const char of " on request") key(char);
    key("\u007f");
    await pause();
    const waiting = latest();
    enter();
    await pause();
    assert.deepEqual(posts, []);
    assert.match(waiting, /The selected decision changed[^]*Press Enter to go on\./);
    assert.doesNotMatch(latest(), /Press Enter to go on/);
    key("Fix the board");
    enter();
    await waitUntil(() => latest().includes("Started mission"), "the new mission");
    assert.deepEqual(posts.map(post => [post.path, post.objective]), [["/missions", "Fix the board"]]);
  }, row);
});

test("an answer is sent only to the question that the row showed when the owner pressed a", async () => {
  const team: TeamQuestions = { id: "t1", revision: 3, decisions: [asks("first", 3)] };
  await onBoard([team], [teamRow], 60_000, async ({ latest, key, enter, posts }) => {
    team.decisions = [asks("first", 3, "elsewhere"), asks("second", 3)];
    key("a");
    key("Yes");
    await pause(); await pause();
    enter();
    await waitUntil(() => settled.test(latest()), "the board to settle the answer");
    assert.deepEqual(posts, []);
    assert.match(latest(), /The selected decision changed/);
  });
});

test("a draft typed after the owner moved to another row does not become the answer of the first row", async () => {
  const other = { ...teamRow, id: "t3", title: "Second team" };
  await onBoard([{ id: "t1", revision: 3, decisions: [asks("first", 3)] }, { id: "t3", revision: 1, decisions: [asks("third", 1)] }], [teamRow, other], 60_000, async ({ latest, key, enter, posts }) => {
    key("a");
    key("\u001b[B");
    key("Meant for the second row");
    key("\u001b[A");
    await pause(); await pause();
    assert.doesNotMatch(latest(), /Meant for the second row/);
    assert.match(latest(), /Press Enter to go on\./);
    enter();
    await pause();
    assert.deepEqual(posts, []);
  });
});

for (const [name, sequence] of [["Up", "\u001b[A"], ["Down", "\u001b[B"], ["Tab", "\t"]] as const) test(`${name} after a dropped answer does not turn the rest of it into a mission`, async () => {
  const team: TeamQuestions = { id: "t1", revision: 3, decisions: [asks("first", 3)] };
  await withTeamAnswer(team, 15, async ({ latest, key, enter, posts }) => {
    team.decisions = [asks("first", 3, "elsewhere")];
    await waitUntil(() => latest().includes("The selected decision changed"), "the review notice");
    key(sequence);
    key(" only after review");
    const waiting = latest();
    enter();
    await pause();
    assert.deepEqual(posts, []);
    assert.match(waiting, /The selected decision changed[^]*Press Enter to go on\./);
    assert.doesNotMatch(latest(), /Press Enter to go on/);
  });
});

test("a mission answer carries the newest revision that the row showed, and its retry repeats the first request", async () => {
  const asked: TeamQuestions = { id: "m1", revision: 3, decisions: [asks("first", 3)] };
  await withTeamAnswer(asked, 15, async ({ latest, enter, posts, host }) => {
    const raise = async (revision: number) => {
      asked.revision = revision;
      host.rows = [{ ...missionRow, title: `Revision ${revision}` }];
      await waitUntil(() => latest().includes(`Revision ${revision}`), `the row of revision ${revision}`);
    };
    await raise(4);
    host.post = 503;
    enter();
    await waitUntil(() => latest().includes("Temporary outage"), "the first attempt to fail");
    await raise(5);
    host.post = undefined;
    enter();
    await waitUntil(() => latest().includes("Answer submitted."), "the retry");
    const sent = { path: "/missions/m1/answer/first", requestId: posts[0]!.requestId, revision: 4, text: "Ship now" };
    assert.deepEqual(posts, [sent, sent]);
  }, missionRow);
});

for (const [selected, rows, notice, withoutField] of [
  ["a goal", [{ ...teamRow, kind: "goal" as const, id: "g1" }], /Goals cannot be answered from this board/],
  ["no row", [], /Select a board row with an open decision first/],
  ["a row without an open question", [{ ...teamRow, id: "t3" }], /The selected row has no open decision/],
  ["a team of an older host", [teamRow], /Run infinite team status t1 to read it, then infinite team answer t1 QUESTION_ID TEXT/, true],
  ["a mission of an older host", [missionRow], /Run infinite mission status m1 to read it, then infinite mission answer m1 QUESTION_ID TEXT/, true],
] as const) for (const typed of [["a", "Ship now"], ["aShip now"]]) test(`with ${selected} selected, ${JSON.stringify(typed.join("|"))} and Enter start no mission`, async () => {
  const open = [{ id: "t1", revision: 3, decisions: [asks("first", 3)] }, { id: "m1", revision: 3, decisions: [asks("first", 3)] }];
  await onBoard(open, [...rows], 60_000, async ({ latest, key, enter, posts }) => {
    for (const text of typed) key(text);
    await pause(); await pause();
    const refused = latest();
    enter();
    await pause();
    assert.deepEqual(posts, []);
    assert.match(refused, notice);
    assert.match(refused, /Press Enter to go on\./);
    key("Fix the board");
    enter();
    await waitUntil(() => latest().includes("Started mission"), "the new mission");
    assert.deepEqual(posts.map(post => [post.path, post.objective]), [["/missions", "Fix the board"]]);
  }, withoutField);
});

for (const [chunks, text] of [[["aYes"], "Yes"], [["a", "quick"], "quick"], [["a", "q"], "q"], [["a", "apply it"], "apply it"]] as const)
  test(`${JSON.stringify(chunks.join("|"))} on a row with a question answers it with ${JSON.stringify(text)}`, async () => {
    await onBoard([{ id: "t1", revision: 3, decisions: [asks("first", 3)] }], [teamRow], 60_000, async ({ latest, key, enter, posts }) => {
      for (const chunk of chunks) key(chunk);
      await pause();
      const draft = latest();
      enter();
      await waitUntil(() => /Answer submitted|Started mission/.test(latest()), "the host to take the text");
      assert.deepEqual(posts.map(post => [post.path, post.text]), [["/teams/t1/decisions/first/answer", text]]);
      assert.match(draft, /Type your answer for the selected row/);
    });
  });

test("a pasted text that starts with a or q is the text of a new mission", async () => {
  await onBoard([{ id: "t1", revision: 3, decisions: [asks("first", 3)] }], [teamRow], 60_000, async ({ latest, key, enter, posts }) => {
    for (const text of ["add tests", "quote the error"]) {
      key(`\u001b[200~${text}\u001b[201~`);
      enter();
      await waitUntil(() => latest().includes("Started mission") && posts.at(-1)?.objective === text, text);
    }
  });
});

test("q leaves the board also when the terminal sends more letters with it", async () => {
  await onBoard([], [teamRow], 60_000, async ({ key, done }) => {
    key("qls");
    assert.equal(await Promise.race([done.then(() => "left"), new Promise(resolve => setTimeout(resolve, 2000, "stayed"))]), "left");
  });
});

test("the notice of a dropped answer stays through a failed board update until the owner goes on", async () => {
  const team: TeamQuestions = { id: "t1", revision: 3, decisions: [asks("first", 3)] };
  await withTeamAnswer(team, 15, async ({ latest, key, enter, host, done }) => {
    team.decisions = [asks("first", 3, "elsewhere")];
    await waitUntil(() => latest().includes("The selected decision changed"), "the review notice");
    host.board = 503;
    await waitUntil(() => latest().includes("Update failed"), "the failed update");
    assert.match(latest(), /The selected decision changed[^]*Press Enter to go on\./);
    host.board = undefined;
    await waitUntil(() => !latest().includes("Update failed"), "the next update");
    key("quickly");
    assert.equal(await Promise.race([done.then(() => "left"), pause().then(() => "stayed")]), "stayed");
    assert.match(latest(), /The selected decision changed[^]*Press Enter to go on\./);
    enter();
    assert.doesNotMatch(latest(), /Press Enter to go on/);
  });
});

test("q still leaves the board directly after it dropped an answer", async () => {
  const team: TeamQuestions = { id: "t1", revision: 3, decisions: [asks("first", 3)] };
  await withTeamAnswer(team, 60_000, async ({ latest, key, enter, done }) => {
    team.decisions = [];
    enter();
    await waitUntil(() => latest().includes("The selected decision changed"), "the review notice");
    key("q");
    assert.equal(await Promise.race([done.then(() => "left"), new Promise(resolve => setTimeout(resolve, 2000, "stayed"))]), "left");
  });
});

test("a refused retry of an unconfirmed mission keeps its request, and the next retry repeats it", async () => {
  const team: TeamQuestions = { id: "t1", revision: 3, decisions: [asks("first", 3)] };
  await withTeamAnswer(team, 60_000, async ({ latest, key, enter, posts, host }) => {
    enter();
    await waitUntil(() => latest().includes("Answer submitted."), "the answer that opens the input line");
    key("Fix the board");
    let refused = "";
    for (const [status, shown] of [[503, "Delivery is unconfirmed"], [429, "Temporary outage"], [undefined, "Started mission"]] as const) {
      host.post = status;
      enter();
      await waitUntil(() => latest().includes(shown), shown);
      if (status === 429) refused = latest();
    }
    const missions = posts.filter(post => post.path === "/missions");
    assert.equal(missions.length, 3);
    assert.deepEqual(missions, [missions[0], missions[0], missions[0]]);
    assert.match(refused, /first attempt is unconfirmed/);
  });
});
