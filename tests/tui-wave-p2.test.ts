import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { HttpError, type ClientApi } from "../packages/host/src/client-api.js";
import type { QueueDecision } from "../packages/host/src/decision-queue.js";
import type { EntryHead } from "../packages/host/src/evidence/entry-types.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import type { BoardEntryCache } from "../packages/host/src/team-watch-board.js";
import { runInteractiveTui } from "../packages/host/src/tui-cli.js";
import { prepareLaunchMutation } from "../packages/host/src/tui-actions.js";
import { matchSlashCommands } from "../packages/host/src/tui-commands.js";
import { createTuiInputParser, MAX_BRACKETED_PASTE_BYTES } from "../packages/host/src/tui-input.js";
import { renderTuiFrame } from "../packages/host/src/tui-render.js";
import { buildOverlayView, createInitialTuiState, reduceTuiInput } from "../packages/host/src/tui-state.js";
import { buildLiveSwarmStatusRow, buildTuiSwarmModel, executeSwarmSlashCommand } from "../packages/host/src/tui-swarm.js";
import type { TuiHostSnapshot, TuiProjectChoice, TuiState } from "../packages/host/src/tui-types.js";
import { expandComposerPrompt, expandSlashProseArg, foldComposerPaste, handleWaveP2SlashCommand } from "../packages/host/src/tui-wave-p2.js";
import type { Session, WorkerState } from "../packages/host/src/types.js";
import type { SoloSpriteRecord, Thread } from "../packages/host/src/wave-p1-types.js";
import {
  FOLDED_PASTE_THRESHOLD_BYTES,
  renderComposerPromptWithChips,
  shouldAutoFoldPaste,
  type PrWatchRegistration,
  type SideChatRecord,
  type ThreadRewindReceipt,
  type TurnCheckpointRecord,
  type TurnDiffResult,
} from "../packages/host/src/wave-p2-types.js";

const THREAD_UUID = "11111111-1111-4111-8111-111111111111";

type ApiCallRecord = { method: string; path: string; body: unknown };

class MockStdin extends EventEmitter {
  isTTY = true;
  rawModes: boolean[] = [];
  setRawMode(flag: boolean) { this.rawModes.push(flag); return this; }
  resume() { return this; }
  pause() { return this; }
  setEncoding() { return this; }
  destroy() { return this; }
}

class MockStdout extends EventEmitter {
  columns = 120;
  rows = 34;
  chunks: string[] = [];
  constructor(public isTTY = true) { super(); }
  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }
  output(): string { return this.chunks.join(""); }
}

function makeProject(overrides: Partial<TuiProjectChoice> = {}): TuiProjectChoice {
  return {
    key: "core:proj-1", repoProjectId: "proj-1", checkoutId: "proj-1", groupId: "core",
    groupName: "Core", repoName: "Infinite", primary: true, teamReady: true, ...overrides,
  } as TuiProjectChoice;
}

function makeSession(overrides: Partial<Session & WorkerState> = {}): Session & Partial<WorkerState> {
  return {
    id: "sess-1", projectId: "proj-1", cwd: "/home/dev/projects/infinite", provider: "codex",
    model: "gpt-6.3-astra", title: "Worker session", createdAt: "2026-12-13T08:00:00.000Z",
    status: "running", contextVersion: 0, context: "", threadId: THREAD_UUID, ...overrides,
  } as unknown as Session & Partial<WorkerState>;
}

function makeSnapshot(overrides: Partial<TuiHostSnapshot> = {}): TuiHostSnapshot {
  return {
    machineLabel: "cloud-host", origin: "http://127.0.0.1:4100", role: "owner", defaultTeamProvider: "claude",
    projects: [makeProject()], board: { items: [] }, sessions: [makeSession()], tasks: [], decisionQueue: [], ...overrides,
  };
}

function makeMember(overrides: Record<string, unknown>): TeamRun["members"][number] {
  return {
    memberId: "m-1", role: "implementer", title: "Worker", sessionId: "sess-1", provider: "codex",
    revision: 1, status: "running", cwd: "/home/dev/projects/infinite", baseCommit: "abcdef1",
    prompt: "Implement slice", cursor: 0, ...overrides,
  } as unknown as TeamRun["members"][number];
}

function makeTeam(overrides: Partial<TeamRun> = {}): TeamRun {
  return {
    id: "team-alpha", projectId: "proj-1", title: "Swarm Board Implementation",
    objective: "Ship TUI Swarm Board and Wave P2 controls", status: "implementing", provider: "claude",
    revision: 1, parallelism: 2, createdAt: "2026-12-13T08:00:00.000Z", updatedAt: "2026-12-13T08:05:00.000Z",
    members: [
      makeMember({ memberId: "coord", role: "project-manager", title: "Coordinator", sessionId: "sess-coord", provider: "claude" }),
      makeMember({ memberId: "sprite-dev", role: "implementer", title: "Sprite Coder", sessionId: "sess-sprite", provider: "codex", taskId: "task-board" }),
    ],
    tasks: [{
      id: "task-board", revision: 1, title: "Render swarm board panes", instructions: "Build 3-pane board renderer",
      dependsOn: [], memberId: "sprite-dev", status: "running", paths: ["packages/host/src/tui-swarm.ts"],
      changedPaths: { paths: ["packages/host/src/tui-swarm.ts", "packages/host/src/tui-render.ts"], truncated: false },
    }],
    checks: [{
      revision: 1, command: { command: "npm", args: ["test"] }, status: "passed", exitCode: 0,
      headCommit: "abcdef1234", output: "14 passed", startedAt: "2026-12-13T08:03:00.000Z", finishedAt: "2026-12-13T08:04:00.000Z",
    }],
    decisions: [], ...overrides,
  } as unknown as TeamRun;
}

function makeMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: "mission-1", projectId: "proj-1", groupId: "core", groupName: "Core", repoProjectIds: ["proj-1"],
    title: "Wave P2 Mission", objective: "Deliver TUI features cleanly", status: "running", revision: 1,
    createdAt: "2026-12-13T08:00:00.000Z", updatedAt: "2026-12-13T08:05:00.000Z",
    coordinator: { memberId: "mission-coord", sessionId: "sess-mcoord", status: "running" }, decisions: [], ...overrides,
  } as unknown as Mission;
}

function makeSprite(overrides: Partial<SoloSpriteRecord> = {}): SoloSpriteRecord {
  return {
    id: "sprite-rec-1", spriteName: "sprite-awake-1", sessionId: "sess-sprite", projectId: "proj-1", provider: "codex",
    state: "online", previewUrl: "http://192.0.2.20:8080/preview", estimatedActiveSpendUsd: 0.42,
    createdAt: "2026-12-13T08:00:00.000Z", updatedAt: "2026-12-13T08:05:00.000Z", ...overrides,
  } as SoloSpriteRecord;
}

function makeEntry(overrides: Partial<EntryHead> = {}): EntryHead {
  return {
    entryId: "entry-1", scope: "run", runId: "team-alpha", revision: 1, seq: 1, state: "active",
    at: "2026-12-13T08:04:00.000Z", kind: "handoff", authority: "claim", author: "member",
    authorRole: "implementer", authorMemberId: "sprite-dev", summary: "@coordinator Ready for review on tui-swarm.ts",
    bodyBytes: 128, paths: ["packages/host/src/tui-swarm.ts"], unreadRequired: ["@coordinator"], ...overrides,
  };
}

function makeMockApi(handler: (call: ApiCallRecord) => unknown | Promise<unknown>): { api: ClientApi; calls: ApiCallRecord[] } {
  const calls: ApiCallRecord[] = [];
  const api = {
    async json<T>(path: string, body?: unknown, _signal?: AbortSignal, _opts?: unknown, method?: string): Promise<T> {
      const record: ApiCallRecord = { method: method ?? (body !== undefined ? "POST" : "GET"), path, body };
      calls.push(record);
      return (await handler(record)) as T;
    },
  } satisfies Pick<ClientApi, "json"> as unknown as ClientApi;
  return { api, calls };
}

test("matchSlashCommands finds all Wave P2 commands and aliases", () => {
  for (const name of ["swarm", "hive", "side", "btw", "checkpoints", "rewind", "auto-rotate", "pr-watch"]) {
    assert.ok(matchSlashCommands(name).length >= 1, `expected slash match for ${name}`);
  }
  assert.equal(matchSlashCommands("hive")[0]?.name, "swarm");
  assert.equal(matchSlashCommands("btw")[0]?.name, "side");
});

test("createTuiInputParser decodes Alt+S / Alt+J and buffers multi-chunk 32 KiB+ bracketed pastes", () => {
  const parse = createTuiInputParser();
  assert.deepEqual(parse("\x1bs"), [{ type: "key", key: "alt-s" }]);
  assert.deepEqual(parse("\x1bS"), [{ type: "key", key: "alt-s" }]);
  assert.deepEqual(parse("\x1b[115;3u"), [{ type: "key", key: "alt-s" }]);
  assert.deepEqual(parse("\x1bj"), [{ type: "key", key: "alt-j" }]);
  assert.deepEqual(parse("\x1bJ"), [{ type: "key", key: "alt-j" }]);
  assert.deepEqual(parse("\x1b[106;3u"), [{ type: "key", key: "alt-j" }]);

  const line = "0123456789abcdef_log_entry\n";
  const payload = line.repeat(Math.ceil((FOLDED_PASTE_THRESHOLD_BYTES + 2048) / Buffer.byteLength(line, "utf8")));
  assert.equal(shouldAutoFoldPaste(payload), true);

  const mid = Math.floor(payload.length / 2);
  assert.deepEqual(parse(`\x1b[200~${payload.slice(0, mid)}`), []);
  assert.deepEqual(parse(payload.slice(mid)), []);
  assert.deepEqual(parse("\x1b[201~"), [{ type: "text", text: payload, pasted: true }]);
});

test("32 KiB+ paste auto-folds into composer chips, renders chip summary, pops on backspace, and expands on submit", () => {
  const base = createInitialTuiState(makeSnapshot(), { selectedProjectKey: "core:proj-1" });

  const smallPaste = "x".repeat(FOLDED_PASTE_THRESHOLD_BYTES - 1);
  assert.equal(shouldAutoFoldPaste(smallPaste), false);
  const inlineRes = reduceTuiInput(base, { type: "text", text: smallPaste, pasted: true });
  assert.equal(inlineRes.state.composer.text.length, FOLDED_PASTE_THRESHOLD_BYTES - 1);
  assert.equal((inlineRes.state.composer.chips ?? []).length, 0);

  let state = reduceTuiInput(base, { type: "text", text: "Analyze failure: ", pasted: false }).state;
  const bigPaste = "TRACE line\n".repeat(3200);
  assert.ok(Buffer.byteLength(bigPaste, "utf8") >= FOLDED_PASTE_THRESHOLD_BYTES);

  const parse = createTuiInputParser();
  for (const chunk of [`\x1b[200~${bigPaste.slice(0, 12000)}`, bigPaste.slice(12000), "\x1b[201~"]) {
    for (const tok of parse(chunk)) state = reduceTuiInput(state, tok).state;
  }

  assert.equal(state.composer.text, "Analyze failure: ");
  assert.equal(state.composer.chips?.length, 1);
  assert.equal(state.composer.chips![0]!.kind, "folded-paste");
  assert.equal(state.composer.chips![0]!.byteLength, Buffer.byteLength(bigPaste, "utf8"));
  assert.match(state.composer.chips![0]!.label, /^Paste #1 · \d+L · \d+\.\d KiB$/);
  assert.match(state.statusNotice, /Auto-folded/);

  const frame = renderTuiFrame(state, buildOverlayView(state), { columns: 100, rows: 28, color: false });
  assert.ok(frame.plainLines.some(line => line.includes("Paste #1")));

  const submitted = reduceTuiInput(state, { type: "key", key: "enter" });
  assert.equal(submitted.effects.length, 1);
  assert.equal(submitted.effects[0]!.kind, "submit");
  if (submitted.effects[0]!.kind === "submit") {
    assert.equal(submitted.effects[0]!.rawText, renderComposerPromptWithChips("Analyze failure: ", state.composer.chips!));
    assert.ok(submitted.effects[0]!.rawText.includes("Analyze failure:"));
    assert.ok(submitted.effects[0]!.rawText.includes(bigPaste));
  }
  assert.equal(submitted.state.composer.text, "");
  assert.equal(submitted.state.composer.chips?.length, 0);

  const backspaced = reduceTuiInput({ ...state, composer: { ...state.composer, text: "", cursor: 0 } }, { type: "key", key: "backspace" });
  assert.equal(backspaced.state.composer.chips?.length, 0);

  const clearedByEsc = reduceTuiInput({ ...state, composer: { ...state.composer, text: "", cursor: 0 } }, { type: "key", key: "escape" });
  assert.equal(clearedByEsc.state.composer.chips?.length, 0);
  assert.match(clearedByEsc.state.statusNotice, /Cleared attachment chips/);

  const validTwoChipPaste = "Z".repeat(490_000);
  const multiFold = foldComposerPaste(base.composer, validTwoChipPaste);
  assert.equal(multiFold.folded, true);
  assert.equal(multiFold.composer.chips?.length, 2);
  const expandedMulti = expandComposerPrompt("", multiFold.composer.chips);
  assert.ok(expandedMulti.includes(validTwoChipPaste.slice(0, 480_000)));
  assert.ok(expandedMulti.includes(validTwoChipPaste.slice(480_000)));

  const tooLargeSecond = foldComposerPaste(multiFold.composer, "Y".repeat(33_000));
  assert.equal(tooLargeSecond.folded, false);
  assert.equal(tooLargeSecond.rejected, true);
  assert.match(tooLargeSecond.statusNotice ?? "", /512000/);

  const overSingleCap = foldComposerPaste(base.composer, "Z".repeat(520_000));
  assert.equal(overSingleCap.folded, false);
  assert.equal(overSingleCap.rejected, true);
  const rejectedViaReducer = reduceTuiInput(multiFold.composer ? { ...base, composer: multiFold.composer } : base, {
    type: "text", text: "Q".repeat(35_000), pasted: true,
  });
  assert.equal(rejectedViaReducer.state.composer.text, "");
  assert.equal(rejectedViaReducer.state.composer.chips?.length, 2);
  assert.match(rejectedViaReducer.state.statusNotice, /512000/);
});

test("live swarm status row renders habitats, claim/receipt counts, pending decisions, and respects honesty rules", () => {
  const idle = createInitialTuiState(makeSnapshot({ sessions: [], board: { items: [] } }));
  assert.equal(buildLiveSwarmStatusRow(idle), null);

  const sessions: (Session & Partial<WorkerState>)[] = [
    makeSession({ id: "sess-coord", provider: "claude", executionLocation: "cloud", status: "running" }),
    makeSession({ id: "sess-sprite", provider: "codex", executionLocation: "sprite", spritePreviewUrl: "http://192.0.2.20:8080/preview", status: "running" }),
    makeSession({ id: "sess-laptop", provider: "codex", executionLocation: "laptop", status: "running", title: "Laptop Worker" }),
  ];
  const entries: EntryHead[] = [
    makeEntry({ entryId: "e1", seq: 1, kind: "report", authority: "claim", summary: "@coordinator initial patch ready" }),
    makeEntry({ entryId: "e2", seq: 2, kind: "check", authority: "receipt", summary: "npm test passed (14/14)", authorRole: undefined, author: "host" }),
  ];
  const decision: QueueDecision = {
    key: "session:sess-coord:perm-1",
    kind: "session",
    priority: 1,
    origin: { kind: "session", id: "sess-coord", title: "Coordinator", projectId: "proj-1" },
    projectName: "Infinite",
    summary: "Allow test run",
    createdAt: "2026-12-13T08:04:00.000Z",
    prompt: { id: "perm-1", title: "Run tests", detail: "bash test run", options: [{ id: "allow", label: "Allow once" }], acceptsText: false },
  } as unknown as QueueDecision;

  const activeState: TuiState = {
    ...createInitialTuiState(makeSnapshot({ sessions, decisionQueue: [decision] }), { selectedProjectKey: "core:proj-1" }),
    swarm: {
      teams: [makeTeam()],
      missions: [],
      sprites: [makeSprite(), makeSprite({ id: "sprite-rec-2", spriteName: "sprite-sleep-2", sessionId: "sess-sleep", state: "warm", previewUrl: undefined })],
      entriesByTeam: { "team-alpha": entries },
      contextByTeam: {},
      entryDetails: {},
    },
  };

  const spans = buildLiveSwarmStatusRow(activeState);
  assert.ok(spans);
  const rowText = spans.map(s => s.text).join("");
  for (const expected of ["InfiniteBox", "Sprite 1 awake", "1 zzz $0/hr", "Laptop", "1 [claim]", "1 [receipt]", "1 pending", "Alt+S /swarm · Alt+J next decision"]) {
    assert.ok(rowText.includes(expected), `missing ${expected} in "${rowText}"`);
  }

  const wideFrame = renderTuiFrame(activeState, buildOverlayView(activeState), { columns: 150, rows: 30, color: false });
  assert.ok(wideFrame.plainLines.join("\n").includes("Alt+S /swarm · Alt+J next decision"));
  const compactFrame = renderTuiFrame(activeState, buildOverlayView(activeState), { columns: 120, rows: 30, color: false });
  assert.ok(compactFrame.plainLines.join("\n").includes("Sprite 1 awake"));

  const unverifiedTeam = makeTeam({
    id: "team-unverified",
    status: "implementing",
    checks: [],
    members: [makeMember({ memberId: "c1", role: "implementer", title: "Coder Claiming Done", sessionId: "sess-unv", provider: "codex", status: "reported" })],
  });
  const claimOnlyState: TuiState = {
    ...createInitialTuiState(
      makeSnapshot({
        sessions: [makeSession({ id: "sess-unv", status: "exited" })],
        board: {
          items: [{ kind: "team", id: "team-unverified", title: "Unverified Team", detail: "Working", status: "running", column: "working", projectName: "Infinite", updatedAt: "2026-12-13T08:05:00.000Z" } as unknown as TuiHostSnapshot["board"]["items"][number]],
        },
      }),
    ),
    swarm: { teams: [unverifiedTeam], missions: [], sprites: [], entriesByTeam: {}, contextByTeam: {}, entryDetails: {} },
  };
  const honestyModel = buildTuiSwarmModel(claimOnlyState);
  assert.equal(honestyModel.receiptCount, 0);
  assert.ok(honestyModel.claimCount >= 1);

  const checkOnlyModel = (teamOverrides: Partial<TeamRun>) => {
    const t = makeTeam({
      id: "team-h",
      revision: 2,
      tasks: [{ id: "task-h", revision: 2, title: "Impl", instructions: "Do", dependsOn: [], memberId: "m-impl", status: "integrated", paths: ["packages/host/src/tui-swarm.ts"] }],
      members: [
        makeMember({ memberId: "m-impl", role: "implementer", title: "Impl", sessionId: "s-i", revision: 2, status: "reported", taskId: "task-h" }),
        makeMember({ memberId: "m-del", role: "delivery", title: "Delivery", sessionId: "s-d", revision: 2, status: "reported" }),
        makeMember({ memberId: "m-eval", role: "evaluator", title: "Eval", sessionId: "s-e", revision: 2, status: "reported" }),
        makeMember({ memberId: "m-rev", role: "reviewer", title: "Reviewer", sessionId: "s-r", revision: 2, status: "reported" }),
      ],
      checks: [{ revision: 2, command: { command: "npm", args: ["test"] }, status: "passed", exitCode: 0, output: "ok", startedAt: "2026-12-13T08:00:00Z", finishedAt: "2026-12-13T08:01:00Z" }],
      ...teamOverrides,
    });
    return buildTuiSwarmModel({
      ...createInitialTuiState(makeSnapshot({ sessions: [] })),
      swarm: { teams: [t], missions: [], sprites: [], entriesByTeam: {}, contextByTeam: {}, entryDetails: {} },
    });
  };

  assert.equal(checkOnlyModel({ review: undefined }).roster.find(r => r.id === "team:team-h")?.badge, "[agent claim]");
  assert.equal(checkOnlyModel({ status: "merged", review: undefined }).roster.find(r => r.id === "team:team-h")?.badge, "[agent claim]");
  assert.equal(checkOnlyModel({ review: { verdict: "approved", summary: "ok", revision: 1 } }).roster.find(r => r.id === "team:team-h")?.badge, "[agent claim]");
  assert.equal(
    checkOnlyModel({
      review: { verdict: "approved", summary: "ok", revision: 2 },
      checks: [{ revision: 2, phase: "setup", command: { command: "npm", args: ["ci"] }, status: "passed", exitCode: 0, output: "ok", startedAt: "2026-12-13T08:00:00Z", finishedAt: "2026-12-13T08:01:00Z" }],
    }).roster.find(r => r.id === "team:team-h")?.badge,
    "[agent claim]",
  );
  assert.equal(
    checkOnlyModel({
      review: { verdict: "approved", summary: "ok", revision: 2 },
      checks: [
        { revision: 2, command: { command: "npm", args: ["test"] }, status: "passed", exitCode: 0, output: "ok", startedAt: "2026-12-13T08:00:00Z", finishedAt: "2026-12-13T08:01:00Z" },
        { revision: 2, command: { command: "npm", args: ["run", "e2e"] }, status: "interrupted", exitCode: null, output: "", startedAt: "2026-12-13T08:01:00Z", finishedAt: "2026-12-13T08:02:00Z" },
      ],
    }).roster.find(r => r.id === "team:team-h")?.badge,
    "[agent claim]",
  );
  const fullyVerified = checkOnlyModel({ review: { verdict: "approved", summary: "ok", revision: 2 } });
  assert.equal(fullyVerified.roster.find(r => r.id === "team:team-h")?.badge, "[host receipt]");
  assert.equal(fullyVerified.roster.find(r => r.id === "member:team-h:m-impl")?.badge, "[host receipt]");
  assert.equal(fullyVerified.roster.find(r => r.id === "member:team-h:m-del")?.badge, "[agent claim]");
  assert.equal(fullyVerified.roster.find(r => r.id === "member:team-h:m-eval")?.badge, "[agent claim]");
  assert.equal(fullyVerified.roster.find(r => r.id === "member:team-h:m-rev")?.badge, "[agent claim]");
});

test("Alt+S opens 3-pane Swarm Board with j/k/Tab/p/z/o/Esc navigation, New divider, and entry detail loading", () => {
  const entries: EntryHead[] = [
    makeEntry({ entryId: "e-seen", seq: 1, kind: "report", authority: "claim", summary: "@coordinator Updated parser tests", paths: ["packages/host/src/tui-input.ts"] }),
    makeEntry({ entryId: "e-new", seq: 2, kind: "check", authority: "receipt", authorRole: undefined, author: "host", summary: "@owner cloud checks passed", paths: ["packages/host/src/tui-swarm.ts"], unreadRequired: ["@owner"] }),
  ];

  const initial: TuiState = {
    ...createInitialTuiState(
      makeSnapshot({
        sessions: [
          makeSession({ id: "sess-coord", status: "running" }),
          makeSession({ id: "sess-sprite", executionLocation: "sprite", spritePreviewUrl: "http://192.0.2.20:8080/preview", status: "running" }),
          makeSession({ id: "sess-fork", executionLocation: "sprite", status: "starting" }),
        ],
      }),
      { selectedProjectKey: "core:proj-1" },
    ),
    swarm: {
      teams: [makeTeam()],
      missions: [makeMission()],
      sprites: [makeSprite(), makeSprite({ id: "sprite-fork", spriteName: "sprite-forking", sessionId: "sess-fork", state: "forking", previewUrl: undefined })],
      entriesByTeam: { "team-alpha": entries },
      contextByTeam: { "team-alpha": [{ memberId: "sprite-dev", sessionId: "sess-sprite", files: [{ path: "packages/host/src/tui-render.ts", reads: 2, edits: 5, lastAt: "2026-12-13T08:05:00.000Z" }] }] },
      entryDetails: { "team-alpha:e-seen": { runId: "team-alpha", entryId: "e-seen", head: entries[0]!, body: { summary: "Detailed parser body", changedPaths: { paths: ["packages/host/src/tui-input.ts"] } } } },
    },
  };

  let res = reduceTuiInput(initial, { type: "key", key: "alt-s" });
  assert.equal(res.state.swarmBoard?.open, true);
  assert.ok(res.effects.some(e => e.kind === "swarm-sync"));

  const preSeen: TuiState = { ...res.state, swarmBoard: { ...res.state.swarmBoard!, lastSeenSeqByTeam: { "team-alpha": 1 } } };
  const text3Pane = renderTuiFrame(preSeen, buildOverlayView(preSeen), { columns: 120, rows: 32, color: false }).plainLines.join("\n");
  for (const label of ["Roster", "Board Posts", "Message & Diff", "─── New ───", "awake :8080", "forking", "[host receipt]"]) {
    assert.ok(text3Pane.includes(label), `expected ${label} in 3-pane board`);
  }

  res = reduceTuiInput(preSeen, { type: "key", key: "tab" });
  assert.equal(res.state.swarmBoard?.activePane, "posts");

  const movedPost = reduceTuiInput(res.state, { type: "text", text: "j", pasted: false });
  assert.equal(movedPost.state.swarmBoard?.postIndex, 1);
  assert.deepEqual(movedPost.effects, [{ kind: "swarm-load-detail", runId: "team-alpha", entryId: "e-new" }]);

  const toDetail = reduceTuiInput(movedPost.state, { type: "key", key: "tab" });
  assert.equal(toDetail.state.swarmBoard?.activePane, "detail");
  assert.equal(toDetail.state.swarmBoard?.detailSource, "posts");
  const detailScrolled = reduceTuiInput(toDetail.state, { type: "text", text: "j", pasted: false });
  assert.equal(detailScrolled.state.swarmBoard?.detailScroll, 1);
  assert.ok(renderTuiFrame(detailScrolled.state, buildOverlayView(detailScrolled.state), { columns: 120, rows: 32, color: false }).plainLines.join("\n").includes("Post:"));

  let filtered = detailScrolled;
  for (const expectedFilter of ["mentions", "receipts", "needs-you", "sprites"] as const) {
    filtered = reduceTuiInput(filtered.state, { type: "text", text: "p", pasted: false });
    assert.equal(filtered.state.swarmBoard?.filter, expectedFilter);
  }
  const spritesFrame = renderTuiFrame(filtered.state, buildOverlayView(filtered.state), { columns: 120, rows: 32, color: false });
  assert.ok(spritesFrame.plainLines.join("\n").includes("Preview (:8080):"));
  assert.ok(spritesFrame.plainLines.join("\n").includes("192.0.2.20:8080"));

  const zoomed = reduceTuiInput(filtered.state, { type: "text", text: "z", pasted: false });
  assert.equal(zoomed.state.swarmBoard?.zoomed, true);
  const zoomedText = renderTuiFrame(zoomed.state, buildOverlayView(zoomed.state), { columns: 100, rows: 28, color: false }).plainLines.join("\n");
  assert.ok(zoomedText.includes("[ZOOMED]"));
  assert.ok(zoomedText.includes("Preview (:8080): http://192.0.2.20:8080/preview"));

  const focused = reduceTuiInput(
    { ...zoomed.state, swarmBoard: { ...zoomed.state.swarmBoard!, activePane: "roster", filter: "all", zoomed: false } },
    { type: "text", text: "o", pasted: false },
  );
  assert.equal(focused.state.swarmBoard?.open, false);
  assert.equal(focused.state.swarmBoard?.lastSeenSeqByTeam["team-alpha"], 2);
  assert.equal(focused.effects[0]?.kind, "focus-task");

  const closedByEsc = reduceTuiInput(preSeen, { type: "key", key: "escape" });
  assert.equal(closedByEsc.state.swarmBoard?.open, false);
  assert.equal(closedByEsc.state.swarmBoard?.lastSeenSeqByTeam["team-alpha"], 2);
  const reopened = reduceTuiInput(closedByEsc.state, { type: "key", key: "alt-s" }).state;
  assert.equal(renderTuiFrame(reopened, buildOverlayView(reopened), { columns: 120, rows: 32, color: false }).plainLines.join("\n").includes("─── New ───"), false);
});

test("Alt+J closes swarm board and cycles through waiting decisionQueue items and needs-input tasks", () => {
  const decision1 = {
    key: "session:sess-1:perm-1", kind: "session", priority: 1,
    origin: { kind: "session", id: "sess-1", title: "Worker 1", projectId: "proj-1" },
    projectName: "Infinite", summary: "Approve file edit", createdAt: "2026-12-13T08:00:00.000Z",
    prompt: { id: "perm-1", title: "Edit file", detail: "Edit tui-swarm.ts", options: [{ id: "allow", label: "Allow" }], acceptsText: false },
  } as unknown as QueueDecision;
  const decision2 = {
    key: "team:team-alpha:d1", kind: "team", priority: 2,
    origin: { kind: "team", id: "team-alpha", title: "Swarm Board", projectId: "proj-1" },
    projectName: "Infinite", revision: 1, held: false, summary: "Choose deployment target", createdAt: "2026-12-13T08:01:00.000Z",
    decision: { id: "d1", question: "Deploy target?", options: ["InfiniteBox", "Sprite"], answerMode: "single-select" },
  } as unknown as QueueDecision;
  const snapshot = makeSnapshot({
    decisionQueue: [decision1, decision2],
    tasks: [{ identity: "session:sess-3", kind: "session", id: "sess-3", title: "Needs input worker", projectLabel: "Infinite", bucket: "needs-input", needsInput: true, status: "running", updatedAt: "2026-12-13T08:02:00.000Z" } as unknown as TuiHostSnapshot["tasks"][number]],
  });

  let state = reduceTuiInput(createInitialTuiState(snapshot), { type: "key", key: "alt-s" }).state;
  assert.equal(state.swarmBoard?.open, true);

  let step = reduceTuiInput(state, { type: "key", key: "alt-j" });
  state = step.state;
  assert.equal(state.swarmBoard?.open, false);
  assert.equal(state.focus?.id, "sess-1");
  assert.equal(state.openPrompt?.key, "session:sess-1:perm-1");
  assert.match(state.statusNotice, /Approval jump \(1\/3\)/);
  assert.equal(step.effects[0]?.kind, "focus-decision");

  step = reduceTuiInput(state, { type: "key", key: "alt-j" });
  state = step.state;
  assert.equal(state.focus?.id, "team-alpha");
  assert.match(state.statusNotice, /Approval jump \(2\/3\)/);

  step = reduceTuiInput(state, { type: "key", key: "alt-j" });
  state = step.state;
  assert.equal(state.focus?.id, "sess-3");
  assert.equal(state.openPrompt, null);
  assert.match(state.statusNotice, /Approval jump \(3\/3\)/);
  assert.equal(step.effects[0]?.kind, "focus-task");

  state = reduceTuiInput(state, { type: "key", key: "alt-j" }).state;
  assert.equal(state.focus?.id, "sess-1");
  assert.match(state.statusNotice, /Approval jump \(1\/3\)/);

  const emptyJump = reduceTuiInput(createInitialTuiState(makeSnapshot()), { type: "key", key: "alt-j" });
  assert.equal(emptyJump.effects.length, 0);
  assert.match(emptyJump.state.statusNotice, /No pending approvals or decisions waiting/);
});

test("Wave P2 slash commands (/side, /checkpoints, /rewind, /pr-watch) call exact host APIs", async () => {
  const sideChat: SideChatRecord = {
    id: "side-1", threadId: THREAD_UUID, sessionId: "sess-1", projectId: "proj-1", cwd: "/home/dev/projects/infinite",
    provider: "codex", pinnedBaseCommit: "abcdef1234567890", readOnlyVerified: true,
    createdAt: "2026-12-13T08:00:00.000Z", updatedAt: "2026-12-13T08:05:00.000Z",
    turns: [
      { id: "st-u1", role: "user", text: "Why did tests fail?", at: "2026-12-13T08:01:00.000Z" },
      { id: "st-a1", role: "assistant", text: "Missing export in tui-render.ts", at: "2026-12-13T08:01:05.000Z" },
    ],
  };
  const checkpoint = {
    id: "cp-2", threadId: THREAD_UUID, sessionId: "sess-1", turnIndex: 2, baselineCommit: "111111112222",
    postTurnCommit: "333333334444", turnFiles: [{ path: "packages/host/src/tui-swarm.ts", status: "M" }],
    excludedExternalPaths: ["README.md"], stale: false, createdAt: "2026-12-13T08:02:00.000Z",
  } as unknown as TurnCheckpointRecord;
  const diffResult: TurnDiffResult = {
    checkpointId: "cp-2", threadId: THREAD_UUID, turnIndex: 2, baselineCommit: "111111112222", postTurnCommit: "333333334444",
    stale: false, files: [{ path: "packages/host/src/tui-swarm.ts", status: "modified", patch: "+export function buildTuiSwarmModel() {}" }],
    excludedExternalPaths: ["README.md"],
  };
  const rewindReceipt: ThreadRewindReceipt = {
    id: "rw-1", threadId: THREAD_UUID, requestId: "req-1", toTurnIndex: 1, mode: "conversation-and-files",
    restoredCommit: "111111112222", invalidatedCheckpointIds: ["cp-2"], invalidatedCheckReceiptIds: ["chk-9"],
    summary: "Restored 1 tracked file from turn 1 baseline", at: "2026-12-13T08:06:00.000Z",
  } as unknown as ThreadRewindReceipt;
  const watch = {
    id: "watch-9", projectId: "proj-1", threadId: THREAD_UUID, repoSlug: "acme/infinite", branch: "feature/wave-p2",
    prNumber: 42, active: true, prePushConfirmed: true, commentWakesEmitted: 0, maxCommentWakes: 5,
    pollIntervalMs: 300_000, createdAt: "2026-12-13T08:05:00.000Z", updatedAt: "2026-12-13T08:05:00.000Z",
  } as unknown as PrWatchRegistration;

  const { api, calls } = makeMockApi(({ method, path }) => {
    if (method === "POST" && path === `/threads/${THREAD_UUID}/side`) return { sideChat, turn: sideChat.turns[1] };
    if (method === "GET" && path === `/threads/${THREAD_UUID}/side`) return { sideChat };
    if (method === "POST" && path === `/threads/${THREAD_UUID}/side/promote`) return { sideChat, promoted: { mode: "steer", requestId: "req-promote" } };
    if (method === "GET" && path === `/threads/${THREAD_UUID}/checkpoints`) return { checkpoints: [checkpoint], staleCheckReceiptIds: ["chk-9"], rewindReceipts: [rewindReceipt] };
    if (method === "GET" && path === `/threads/${THREAD_UUID}/checkpoints/2/diff`) return diffResult;
    if (method === "POST" && path === `/threads/${THREAD_UUID}/rewind`) return rewindReceipt;
    if (method === "GET" && path === "/pr-watch?projectId=proj-1") return { watches: [watch] };
    if (method === "POST" && path === "/pr-watch") return watch;
    if (method === "DELETE" && path === "/pr-watch/watch-9") return { removed: true };
    throw new Error(`Unexpected API call: ${method} ${path}`);
  });

  let state: TuiState = {
    ...createInitialTuiState(makeSnapshot(), { selectedProjectKey: "core:proj-1" }),
    selectedSessionId: "sess-1",
    activeThread: { id: THREAD_UUID, projectId: "proj-1", activeSessionId: "sess-1", sessionIds: ["sess-1"] } as unknown as Thread,
  };

  let res = await handleWaveP2SlashCommand(api, state, "side", "Why did tests fail?", "/side Why did tests fail?");
  assert.equal(res.handled, true);
  if (res.handled) state = res.state;
  assert.equal((calls.at(-1)?.body as { question: string }).question, "Why did tests fail?");

  res = await handleWaveP2SlashCommand(api, state, "side", "show", "/side show");
  if (res.handled) state = res.state;
  assert.match(state.transcript.at(-1)?.lines.join("\n") ?? "", /abcdef12/);

  res = await handleWaveP2SlashCommand(api, state, "side", "promote 1 --steer Apply now", "/side promote 1 --steer Apply now");
  if (res.handled) state = res.state;
  assert.equal(calls.at(-1)?.path, `/threads/${THREAD_UUID}/side/promote`);
  assert.equal((calls.at(-1)?.body as { mode: string }).mode, "steer");
  assert.equal((calls.at(-1)?.body as { sideTurnId: string }).sideTurnId, "st-a1");

  res = await handleWaveP2SlashCommand(api, state, "checkpoints", "", "/checkpoints");
  if (res.handled) state = res.state;
  assert.match(state.transcript.at(-1)?.lines.join("\n") ?? "", /Turn #2/);

  res = await handleWaveP2SlashCommand(api, state, "checkpoints", "2", "/checkpoints 2");
  if (res.handled) state = res.state;
  assert.match(state.transcript.at(-1)?.lines.join("\n") ?? "", /Excluded external/);

  res = await handleWaveP2SlashCommand(api, state, "rewind", "1 --files", "/rewind 1 --files");
  assert.equal(res.handled, true);
  if (res.handled) state = res.state;
  assert.equal(state.pendingRewind?.turnIndex, 1);
  assert.equal(calls.some(c => c.path.endsWith("/rewind")), false);
  assert.match(state.transcript.at(-1)?.lines.join("\n") ?? "", /\/home\/dev\/projects\/infinite/);
  assert.match(state.transcript.at(-1)?.lines.join("\n") ?? "", /--files --yes/);

  res = await handleWaveP2SlashCommand(api, state, "rewind", "1 --files", "/rewind 1 --files");
  assert.equal(res.handled, true);
  if (res.handled) {
    assert.equal(res.refreshSnapshot, true);
    state = res.state;
  }
  assert.equal(state.pendingRewind, null);
  assert.equal((calls.at(-1)?.body as { mode: string }).mode, "conversation-and-files");

  res = await handleWaveP2SlashCommand(api, state, "rewind", "1 --files --yes", "/rewind 1 --files --yes");
  assert.equal(res.handled, true);
  assert.equal((calls.at(-1)?.body as { mode: string }).mode, "conversation-and-files");

  await assert.rejects(
    () => handleWaveP2SlashCommand(api, state, "rewind", "1 --files", "/rewind 1 --files", undefined, { tty: false }),
    /Non-interactive \/rewind --files requires --yes/,
  );

  res = await handleWaveP2SlashCommand(api, state, "rewind", "2 --conversation", "/rewind 2 --conversation");
  assert.equal((calls.at(-1)?.body as { mode: string }).mode, "conversation-only");

  await assert.rejects(() => handleWaveP2SlashCommand(api, state, "rewind", "1 --files --conversation", "/rewind 1 --files --conversation"), /not both/);

  await handleWaveP2SlashCommand(api, state, "pr-watch", "list", "/pr-watch list");
  assert.equal(calls.at(-1)?.path, "/pr-watch?projectId=proj-1");

  await handleWaveP2SlashCommand(api, state, "pr-watch", "acme/infinite feature/wave-p2 42 --confirm-pre-push", "/pr-watch acme/infinite feature/wave-p2 42 --confirm-pre-push");
  const watchBody = calls.at(-1)?.body as { projectId: string; threadId?: string; repoSlug: string; branch: string; prNumber: number; prePushConfirmed: boolean };
  assert.deepEqual(
    { projectId: watchBody.projectId, threadId: watchBody.threadId, repoSlug: watchBody.repoSlug, branch: watchBody.branch, prNumber: watchBody.prNumber, prePushConfirmed: watchBody.prePushConfirmed },
    { projectId: "proj-1", threadId: THREAD_UUID, repoSlug: "acme/infinite", branch: "feature/wave-p2", prNumber: 42, prePushConfirmed: true },
  );

  await handleWaveP2SlashCommand(api, state, "pr-watch", "off watch-9", "/pr-watch off watch-9");
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.path, "/pr-watch/watch-9");

  let promoteFailureStatus: number | undefined;
  let prWatchFailureStatus: number | undefined;
  const retryApi = makeMockApi(({ method, path }) => {
    if (method === "GET" && path === `/threads/${THREAD_UUID}/side`) return { sideChat };
    if (method === "POST" && path === `/threads/${THREAD_UUID}/side/promote`) {
      if (promoteFailureStatus !== undefined) throw Object.assign(new Error("transient or refused"), { status: promoteFailureStatus });
      return { sideChat, promoted: { mode: "steer", requestId: "ok" } };
    }
    if (method === "POST" && path === "/pr-watch") {
      if (prWatchFailureStatus !== undefined) throw Object.assign(new Error("transient or refused"), { status: prWatchFailureStatus });
      return watch;
    }
    throw new Error(`Unexpected: ${method} ${path}`);
  });

  promoteFailureStatus = 503;
  await assert.rejects(() => handleWaveP2SlashCommand(retryApi.api, state, "side", "promote 1 --steer Retry test", "/side promote 1 --steer Retry test"));
  const pinnedPromoteId = (retryApi.calls.at(-1)?.body as { requestId: string }).requestId;
  promoteFailureStatus = undefined;
  await handleWaveP2SlashCommand(retryApi.api, state, "side", "promote 1 --steer Retry test", "/side promote 1 --steer Retry test");
  assert.equal((retryApi.calls.at(-1)?.body as { requestId: string }).requestId, pinnedPromoteId);

  promoteFailureStatus = 409;
  await assert.rejects(() => handleWaveP2SlashCommand(retryApi.api, state, "side", "promote 1 --steer Retry test", "/side promote 1 --steer Retry test"));
  const refusedPromoteId = (retryApi.calls.at(-1)?.body as { requestId: string }).requestId;
  promoteFailureStatus = undefined;
  await handleWaveP2SlashCommand(retryApi.api, state, "side", "promote 1 --steer Retry test", "/side promote 1 --steer Retry test");
  assert.notEqual((retryApi.calls.at(-1)?.body as { requestId: string }).requestId, refusedPromoteId);

  prWatchFailureStatus = 503;
  await assert.rejects(() => handleWaveP2SlashCommand(retryApi.api, state, "pr-watch", "acme/infinite feature/retry 77 --confirm-pre-push", "/pr-watch acme/infinite feature/retry 77 --confirm-pre-push"));
  const pinnedWatchId = (retryApi.calls.at(-1)?.body as { requestId: string }).requestId;
  prWatchFailureStatus = undefined;
  await handleWaveP2SlashCommand(retryApi.api, state, "pr-watch", "acme/infinite feature/retry 77 --confirm-pre-push", "/pr-watch acme/infinite feature/retry 77 --confirm-pre-push");
  assert.equal((retryApi.calls.at(-1)?.body as { requestId: string }).requestId, pinnedWatchId);

  prWatchFailureStatus = 409;
  await assert.rejects(() => handleWaveP2SlashCommand(retryApi.api, state, "pr-watch", "acme/infinite feature/retry 77 --confirm-pre-push", "/pr-watch acme/infinite feature/retry 77 --confirm-pre-push"));
  const refusedWatchId = (retryApi.calls.at(-1)?.body as { requestId: string }).requestId;
  prWatchFailureStatus = undefined;
  await handleWaveP2SlashCommand(retryApi.api, state, "pr-watch", "acme/infinite feature/retry 77 --confirm-pre-push", "/pr-watch acme/infinite feature/retry 77 --confirm-pre-push");
  assert.notEqual((retryApi.calls.at(-1)?.body as { requestId: string }).requestId, refusedWatchId);
});

test("executeSwarmSlashCommand handles non-TTY --json output cleanly and preloads board data in TTY mode", async () => {
  const entry = makeEntry({ entryId: "e-top", seq: 3 });
  const { api, calls } = makeMockApi(({ path }) => {
    if (path === "/teams?view=list") return { teams: [makeTeam()] };
    if (path === "/missions") return { missions: [] };
    if (path === "/solo-sprites") return { sprites: [makeSprite()] };
    if (path.startsWith("/teams/team-alpha/entries?")) return { entries: [entry], cursor: 3, more: false };
    if (path === "/teams/team-alpha/context") return { members: [{ memberId: "sprite-dev", sessionId: "sess-sprite", files: [] }] };
    if (path === "/teams/team-alpha/entries/e-top") return { head: entry, body: { summary: "Loaded detail body" } };
    return {};
  });

  const caches = new Map<string, BoardEntryCache>();
  const base = createInitialTuiState(makeSnapshot(), { selectedProjectKey: "core:proj-1" });

  const jsonResult = await executeSwarmSlashCommand(api, base, "--json", "/swarm --json", { tty: false, json: false }, caches);
  const summary = jsonResult.jsonSummary?.swarm as { active: boolean; workerCount: number; habitats: { summary: string } };
  assert.equal(summary.active, true);
  assert.ok(summary.workerCount >= 2);
  assert.ok(summary.habitats.summary.includes("Sprite"));

  const ttyResult = await executeSwarmSlashCommand(api, base, "board", "/swarm board", { tty: true, json: false }, caches);
  assert.equal(ttyResult.state.swarmBoard?.open, true);
  assert.ok(calls.some(c => c.path === "/teams/team-alpha/context"));
  assert.ok(calls.some(c => c.path === "/teams/team-alpha/entries/e-top"));
  assert.equal(ttyResult.state.swarm?.entryDetails["team-alpha:e-top"]?.entryId, "e-top");
});

test("runInteractiveTui integrates non-TTY /swarm --json and TTY Alt+S, Alt+J, /btw aliases end-to-end", async () => {
  const entry = makeEntry({ entryId: "e-live", seq: 4 });
  const decision = {
    key: "session:sess-1:perm-9",
    kind: "session",
    priority: 1,
    origin: { kind: "session", id: "sess-1", title: "Worker", projectId: "proj-1" },
    projectName: "Infinite",
    summary: "Approve command",
    createdAt: "2026-12-13T08:05:00.000Z",
    prompt: { id: "perm-9", title: "Run command", detail: "bash run", options: [{ id: "allow", label: "Allow" }], acceptsText: false },
  } as unknown as QueueDecision;
  const sideChat: SideChatRecord = {
    id: "side-live",
    threadId: THREAD_UUID,
    sessionId: "sess-1",
    projectId: "proj-1",
    cwd: "/home/dev/projects/infinite",
    provider: "codex",
    pinnedBaseCommit: "deadbeef1234",
    readOnlyVerified: true,
    createdAt: "2026-12-13T08:00:00.000Z",
    updatedAt: "2026-12-13T08:05:00.000Z",
    turns: [
      { id: "q1", role: "user", text: "Alias check", at: "2026-12-13T08:05:00.000Z" },
      { id: "a1", role: "assistant", text: "Side reply works", at: "2026-12-13T08:05:01.000Z" },
    ],
  };

  const { api, calls } = makeMockApi(({ method, path }) => {
    if (path === "/me") return { role: "owner", machine: { label: "cloud-host" }, terminal: { stream: true, raw: true }, projects: [{ id: "proj-1", name: "Infinite" }] };
    if (path === "/project-groups") {
      return { groups: [{ id: "core", name: "Core", repos: [{ projectId: "proj-1", name: "Infinite", path: "/home/dev/projects/infinite", checkouts: [{ projectId: "proj-1", name: "Infinite", path: "/home/dev/projects/infinite", primary: true, teamReady: true }] }] }], suggestions: [] };
    }
    if (path === "/board") return { items: [] };
    if (path === "/decision-queue") return { decisions: [decision], items: [decision] };
    if (path === "/sessions" && method === "POST") return { id: "sess-new", title: "Inspect logs", status: "running" };
    if (path === "/sessions") return { sessions: [makeSession()] };
    if (path === "/sessions/sess-1") return makeSession();
    if (path === "/sessions/sess-new") return makeSession({ id: "sess-new" });
    if (path === "/halt") return { host: null, projects: [] };
    if (path === "/fuse") return { host: { state: "closed" }, projects: [] };
    if (path === "/provider-accounts") return { accounts: [], instances: [], continuations: [], quotaPools: [] };
    if (path === "/quota-pools") return { quotaPools: [] };
    if (path === "/goals") return { goals: [] };
    if (path === "/teams?view=list") return { teams: [makeTeam()] };
    if (path === "/missions") return { missions: [] };
    if (path === "/solo-sprites") return { sprites: [makeSprite()] };
    if (path.startsWith("/teams/team-alpha/entries?")) return { entries: [entry], cursor: 4, more: false };
    if (path === "/teams/team-alpha/context") return { members: [] };
    if (path === "/teams/team-alpha/entries/e-live") return { head: entry, body: { summary: "Live entry detail" } };
    if (path === `/threads/${THREAD_UUID}/side` && method === "POST") return { sideChat, turn: sideChat.turns[1] };
    if (path === "/threads") return { threads: [{ id: THREAD_UUID, activeSessionId: "sess-1", sessionIds: ["sess-1"] }] };
    return {};
  });

  type TuiConfigArg = Parameters<typeof runInteractiveTui>[1];
  type TuiOptionsArg = Parameters<typeof runInteractiveTui>[3];
  type TuiRuntimeArg = NonNullable<Parameters<typeof runInteractiveTui>[5]>;
  const config = { origin: "http://127.0.0.1:4100", token: "test-token" } as TuiConfigArg;
  const nonTtyOut = new MockStdout(false);
  const nonTtyIn = Object.assign(new MockStdin(), { isTTY: false });
  let loggedJson = "";
  const origLog = console.log;
  console.log = (...args: unknown[]) => { loggedJson += args.map(String).join(" "); };
  try {
    await runInteractiveTui(api, config, "/home/dev/projects/infinite/config.json", { "--json": true } as TuiOptionsArg, ["/swarm"], { input: nonTtyIn as unknown as TuiRuntimeArg["input"], output: nonTtyOut as unknown as TuiRuntimeArg["output"], pollIntervalMs: 60_000 });
  } finally { console.log = origLog; }
  const jsonParsed = JSON.parse(loggedJson.trim()) as { ok: boolean; swarm: { active: boolean; workerCount: number } };
  assert.equal(jsonParsed.ok, true);
  assert.equal(jsonParsed.swarm.active, true);
  assert.ok(jsonParsed.swarm.workerCount >= 2);
  const nonTtyPlainOut = new MockStdout(false);
  await runInteractiveTui(api, config, "/home/dev/projects/infinite/config.json", {} as TuiOptionsArg, ["/swarm"], { input: nonTtyIn as unknown as TuiRuntimeArg["input"], output: nonTtyPlainOut as unknown as TuiRuntimeArg["output"], pollIntervalMs: 60_000 });
  assert.ok(nonTtyPlainOut.output().includes("Swarm Board ·"));
  const ttyIn = new MockStdin();
  const ttyOut = new MockStdout(true);
  const runPromise = runInteractiveTui(api, config, "/home/dev/projects/infinite/config.json", {} as TuiOptionsArg, [], { input: ttyIn as unknown as TuiRuntimeArg["input"], output: ttyOut as unknown as TuiRuntimeArg["output"], pollIntervalMs: 60_000 });
  const waitUntil = async (pred: () => boolean, label: string) => {
    const deadline = Date.now() + 2500;
    while (!pred()) { if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`); await new Promise(resolve => setTimeout(resolve, 10)); }
  };

  await waitUntil(() => ttyOut.output().length > 0, "initial TTY frame");
  ttyIn.emit("data", Buffer.from("\x1bs"));
  await waitUntil(() => ttyOut.output().includes("Roster") && ttyOut.output().includes("Board Posts"), "Swarm board open");

  ttyIn.emit("data", Buffer.from("\x1bj"));
  await waitUntil(() => ttyOut.output().includes("Approval jump (1/1)"), "Alt+J jump");

  ttyIn.emit("data", Buffer.from("/btw Alias check\r"));
  await waitUntil(() => calls.some(c => c.method === "POST" && c.path === `/threads/${THREAD_UUID}/side`), "/btw POST");

  ttyIn.emit("data", Buffer.from("\x04"));
  await runPromise;
});

test("bounded 512 KiB bracketed paste preserves tabs/newlines, strips unsafe C0, and discards overflow", () => {
  const parse = createTuiInputParser();
  const withTabs = "all:\n\t@echo\tok\x00\x07\x0b\x7f\r\nend";
  assert.deepEqual(parse(`\x1b[200~${withTabs}\x1b[201~`), [{ type: "text", text: "all:\n\t@echo\tok\nend", pasted: true }]);

  const folded = foldComposerPaste(createInitialTuiState(makeSnapshot()).composer, "\tline\n".repeat(7000));
  assert.equal(folded.folded, true);
  assert.ok(folded.chip?.content.startsWith("\tline\n"));
  assert.ok(expandComposerPrompt("Fix Makefile", folded.composer.chips).includes("\tline\n"));

  const multiByteOverflow = "🚀".repeat(128_001);
  assert.ok(Buffer.byteLength(multiByteOverflow, "utf8") > MAX_BRACKETED_PASTE_BYTES);
  const overflowTokens = parse(`\x1b[200~${multiByteOverflow.slice(0, 260_000)}`);
  assert.equal(overflowTokens.length, 1);
  assert.equal(overflowTokens[0]?.type, "paste-error");
  assert.deepEqual(parse("extra overflow chunk without end"), []);
  assert.deepEqual(parse("\x1b[201~after"), [{ type: "text", text: "after", pasted: false }]);

  const errReduced = reduceTuiInput(createInitialTuiState(makeSnapshot()), overflowTokens[0]!);
  assert.match(errReduced.state.statusNotice, /512000/);
  assert.equal(errReduced.state.transcript.at(-1)?.authority, "error");
});

test("/rewind enforces target-project guard, two-step --files confirm, /auto-rotate, and non-TTY refusal", async () => {
  let threadAutoRotate = false;
  const { api, calls } = makeMockApi(({ method, path, body }) => {
    if (method === "GET" && path === `/threads/${THREAD_UUID}`) return { id: THREAD_UUID, projectId: "proj-1", activeSessionId: "sess-1", sessionIds: ["sess-1"], autoRotateEnabled: threadAutoRotate };
    if (method === "PUT" && path === `/threads/${THREAD_UUID}`) {
      threadAutoRotate = Boolean((body as { autoRotateEnabled: boolean }).autoRotateEnabled);
      return { id: THREAD_UUID, projectId: "proj-1", activeSessionId: "sess-1", sessionIds: ["sess-1"], autoRotateEnabled: threadAutoRotate };
    }
    if (method === "POST" && path === `/threads/${THREAD_UUID}/rewind`) {
      const b = body as { requestId: string; turnIndex: number; mode: string };
      return { id: "rw-guard", requestId: b.requestId, threadId: THREAD_UUID, sessionId: "sess-1", toTurnIndex: b.turnIndex, mode: b.mode, invalidatedCheckpointIds: [], invalidatedCheckReceiptIds: [], rewoundAt: "2026-12-13T08:10:00.000Z", summary: "ok" };
    }
    throw new Error(`Unexpected: ${method} ${path}`);
  });

  const twoProjSnapshot = makeSnapshot({
    projects: [makeProject(), makeProject({ key: "core:proj-2", repoProjectId: "proj-2", checkoutId: "proj-2", primary: false })],
    sessions: [makeSession({ id: "sess-1", projectId: "proj-1", status: "running" })],
  });
  const emptyProj2 = createInitialTuiState(twoProjSnapshot, { selectedProjectKey: "core:proj-2" });
  await assert.rejects(() => handleWaveP2SlashCommand(api, emptyProj2, "rewind", "1 --files --yes", "/rewind 1 --files --yes"), /No active session or thread/);
  const crossFocused: TuiState = { ...emptyProj2, selectedSessionId: "sess-1", activeThread: { id: THREAD_UUID, projectId: "proj-1", activeSessionId: "sess-1", sessionIds: ["sess-1"] } as unknown as Thread };
  await assert.rejects(() => handleWaveP2SlashCommand(api, crossFocused, "rewind", "1 --files --yes", "/rewind 1 --files --yes"), /belongs to project "proj-1", not selected project "proj-2"/);
  assert.equal(calls.some(c => c.path.endsWith("/rewind")), false);

  const proj1State: TuiState = { ...createInitialTuiState(twoProjSnapshot, { selectedProjectKey: "core:proj-1" }), selectedSessionId: "sess-1", activeThread: { id: THREAD_UUID, projectId: "proj-1", activeSessionId: "sess-1", sessionIds: ["sess-1"], autoRotateEnabled: false } as unknown as Thread };
  const statusRes = await handleWaveP2SlashCommand(api, proj1State, "auto-rotate", "", "/auto-rotate");
  assert.equal(statusRes.handled, true);
  if (statusRes.handled) assert.match(statusRes.state.statusNotice, /is off/);
  const onRes = await handleWaveP2SlashCommand(api, proj1State, "auto-rotate", "on", "/auto-rotate on");
  if (onRes.handled) { assert.equal(onRes.state.activeThread?.autoRotateEnabled, true); assert.match(onRes.state.statusNotice, /enabled/); }
  await handleWaveP2SlashCommand(api, proj1State, "auto-rotate", "off", "/auto-rotate off");
  assert.deepEqual(calls.slice(-2).map(c => ({ method: c.method, body: c.body })), [{ method: "PUT", body: { autoRotateEnabled: true } }, { method: "PUT", body: { autoRotateEnabled: false } }]);
});

test("folded paste chips expand on prose commands without flag injection, refuse non-prose commands, --json /swarm redacts secrets, and /retry replays wave-p2 mutations", async () => {
  const spriteBait = "--sprite --provider codex --model bad-model --effort xhigh\n" + "log line\n".repeat(4500);
  const base = createInitialTuiState(makeSnapshot(), { selectedProjectKey: "core:proj-1" });
  const withChip = reduceTuiInput(base, { type: "text", text: spriteBait, pasted: true }).state;
  const chipCount = withChip.composer.chips?.length ?? 0;
  assert.ok(chipCount > 0);
  for (const cmd of ["/switch codex", "/move cloud", "/rewind 1", "/side", "/side show", "/side promote 1", "/queue", "/queue list", "/queue rm 1", "/queue promote 1"]) {
    const typed = reduceTuiInput(withChip, { type: "text", text: cmd, pasted: false }).state;
    const submitted = reduceTuiInput(typed, { type: "key", key: "enter" });
    assert.equal(submitted.effects.some(e => e.kind === "run-command"), false, cmd);
    assert.match(submitted.state.statusNotice, /apply only to prompt commands/, cmd);
    assert.equal(submitted.state.composer.chips?.length, chipCount, cmd);
    assert.equal(submitted.state.composer.text, cmd);
  }
  for (const cmd of ["/session codex Analyze", "/side Explain this log", "/queue Follow-up check", "/team --provider claude Build X"]) {
    const typed = reduceTuiInput(withChip, { type: "text", text: cmd, pasted: false }).state;
    const submitted = reduceTuiInput(typed, { type: "key", key: "enter" });
    assert.equal(submitted.effects[0]?.kind, "run-command", cmd);
    if (submitted.effects[0]?.kind === "run-command") {
      assert.equal(submitted.effects[0].arg.includes("--sprite"), false, cmd);
      assert.equal(submitted.effects[0].chips?.length, chipCount, cmd);
    }
  }

  let failWatch = true; let failPromote = true; let failRewind = true;
  const sideChat: SideChatRecord = { id: "s1", threadId: THREAD_UUID, sessionId: "sess-1", projectId: "proj-1", cwd: "/home/dev/projects/infinite", provider: "codex", pinnedBaseCommit: "abcdef12", readOnlyVerified: true, createdAt: "2026-12-13T08:00:00.000Z", updatedAt: "2026-12-13T08:01:00.000Z", turns: [{ id: "st-a1", role: "assistant", text: "Answer", at: "2026-12-13T08:01:00.000Z" }] };
  const secretEntry = makeEntry({ entryId: "e-sec", seq: 9, summary: "Steer https://alice:pw123@ci.example/job?token=tok1#frag Bearer secretTok sk-proj-999 ghp_abc123 github_pat_xyz99 xoxb-111-aaa password=hunter2&key=k9" });
  const { api, calls } = makeMockApi(({ method, path }) => {
    if (path === "/me") return { role: "owner", machine: { label: "cloud-host" }, projects: [{ id: "proj-1", name: "Infinite" }] };
    if (path === "/project-groups") return { groups: [{ id: "core", name: "Core", repos: [{ projectId: "proj-1", name: "Infinite", path: "/home/dev/projects/infinite", checkouts: [{ projectId: "proj-1", name: "Infinite", path: "/home/dev/projects/infinite", primary: true, teamReady: true }] }] }], suggestions: [] };
    if (path === "/board") return { items: [] };
    if (path === "/decision-queue") return { decisions: [] };
    if (path === "/projects/proj-1/team") return { hostSetup: { ready: true }, team: { establishChecks: true } };
    if (path === "/sessions" && method === "POST") return { id: "sess-new", title: "Analyze", status: "running" };
    if (path === "/sessions") return { sessions: [makeSession()] };
    if (path === "/sessions/sess-1") return makeSession();
    if (path === "/sessions/sess-new") return makeSession({ id: "sess-new", threadId: THREAD_UUID });
    if (path === "/sessions/sess-new/followups" && method === "POST") return { paused: false, items: [{ id: "fu-1", text: "Follow-up check", mode: "queue", createdAt: "2026-12-13T08:05:00.000Z" }] };
    if (path === "/sessions/sess-new/followups") return { paused: false, items: [] };
    if (path === "/halt") return { host: null, projects: [] };
    if (path === "/fuse") return { host: { state: "closed" }, projects: [] };
    if (path === "/provider-accounts") return { accounts: [], instances: [], continuations: [], quotaPools: [] };
    if (path === "/teams?view=list") return { teams: [makeTeam()] };
    if (path === "/missions") return { missions: [] };
    if (path === "/solo-sprites") return { sprites: [makeSprite({ previewUrl: "https://u:p@sp-1.sprites.dev:8080/ui?token=url_sec_777#h" })] };
    if (path.startsWith("/teams/team-alpha/entries?")) return { entries: [secretEntry], cursor: 9, more: false };
    if (path === "/threads") return { threads: [{ id: THREAD_UUID, projectId: "proj-1", activeSessionId: "sess-1", sessionIds: ["sess-1", "sess-new"] }] };
    if (path === `/threads/${THREAD_UUID}/side` && method === "POST") return { sideChat, turn: sideChat.turns[0]! };
    if (path === `/threads/${THREAD_UUID}/side` && method === "GET") return { sideChat };
    if (path === "/pr-watch" && method === "POST") { if (failWatch) { failWatch = false; throw new HttpError(503, "busy"); } return { id: "w1", projectId: "proj-1", repoSlug: "acme/infinite", branch: "main", prNumber: 9, prePushConfirmed: true, maxCommentWakes: 10, pollIntervalMs: 120000 }; }
    if (path === `/threads/${THREAD_UUID}/side/promote` && method === "POST") { if (failPromote) { failPromote = false; throw new HttpError(503, "busy"); } return { sideChat, promoted: { mode: "steer", requestId: "ok" } }; }
    if (path === `/threads/${THREAD_UUID}/rewind` && method === "POST") { if (failRewind) { failRewind = false; throw new HttpError(503, "busy"); } return { id: "rw1", requestId: "ok", threadId: THREAD_UUID, sessionId: "sess-1", toTurnIndex: 1, mode: "conversation-and-files", invalidatedCheckpointIds: [], invalidatedCheckReceiptIds: [], rewoundAt: "2026-12-13T08:10:00.000Z", summary: "ok" }; }
    return {};
  });

  const teamArg = expandSlashProseArg("team", "--provider claude Build X", [{ id: "dq-1", kind: "diff-quote", label: "Diff #1", content: "--provider codex --sprite\n+fix", byteLength: 32 }]);
  const teamMut = await prepareLaunchMutation(api, base, teamArg, { mode: "team" });
  const teamBody = teamMut.body as { provider: string; objective: string };
  assert.equal(teamBody.provider, "claude");
  assert.ok(teamBody.objective.includes("Build X") && teamBody.objective.includes("--provider codex --sprite"));

  type TuiOpts = Parameters<typeof runInteractiveTui>[3];
  type TuiRt = NonNullable<Parameters<typeof runInteractiveTui>[5]>;
  const cfg = { origin: "http://127.0.0.1:4100", token: "t" } as Parameters<typeof runInteractiveTui>[1];
  const nonTtyIn = Object.assign(new MockStdin(), { isTTY: false });
  const prevExit = process.exitCode;
  let captured = "";
  const origLog = console.log;
  console.log = (...args: unknown[]) => { captured = args.map(String).join(" "); };
  try {
    await runInteractiveTui(api, cfg, "/home/dev/projects/infinite/config.json", { "--json": true } as TuiOpts, ["/swarm"], { input: nonTtyIn as unknown as TuiRt["input"], output: new MockStdout(false) as unknown as TuiRt["output"], pollIntervalMs: 60_000 });
    const swarmOut = JSON.parse(captured) as { ok: boolean; swarm: { roster: { previewUrl?: string }[]; posts: { summary: string }[] } };
    assert.equal(swarmOut.ok, true);
    assert.equal("transcript" in swarmOut, false);
    assert.equal("snapshot" in swarmOut, false);
    assert.equal(swarmOut.swarm.roster.find(r => r.previewUrl)?.previewUrl, "https://sp-1.sprites.dev:8080/ui");
    for (const secret of ["pw123", "tok1", "frag", "secretTok", "sk-proj-999", "ghp_abc123", "github_pat_xyz99", "xoxb-111-aaa", "hunter2", "k9", "url_sec_777"]) {
      assert.equal(captured.includes(secret), false, `secret ${secret} leaked in --json /swarm`);
    }

    await runInteractiveTui(api, cfg, "/home/dev/projects/infinite/config.json", { "--json": true } as TuiOpts, ["/rewind 1 --files"], { input: nonTtyIn as unknown as TuiRt["input"], output: new MockStdout(false) as unknown as TuiRt["output"], pollIntervalMs: 60_000 });
    assert.equal((JSON.parse(captured) as { ok: boolean }).ok, false);
    assert.equal(calls.some(c => c.path.endsWith("/rewind")), false);
  } finally {
    console.log = origLog;
    process.exitCode = prevExit;
  }

  const ttyIn = new MockStdin();
  const ttyOut = new MockStdout(true);
  const waitUntil = async (pred: () => boolean, label: string) => {
    const deadline = Date.now() + 2500;
    while (!pred()) { if (Date.now() > deadline) throw new Error(`Timed out: ${label}`); await new Promise(r => setTimeout(r, 10)); }
  };
  const runPromise = runInteractiveTui(api, cfg, "/home/dev/projects/infinite/config.json", {} as TuiOpts, [], { input: ttyIn as unknown as TuiRt["input"], output: ttyOut as unknown as TuiRt["output"], pollIntervalMs: 60_000 });
  await waitUntil(() => ttyOut.output().length > 0, "boot");
  const outAfterBoot = ttyOut.output().length;
  ttyIn.emit("data", Buffer.from(`\x1b[200~${spriteBait}\x1b[201~/session codex Analyze\r`));
  await waitUntil(() => ttyOut.output().slice(outAfterBoot).includes("Started session"), "session confirmed");
  const sessBody = calls.find(c => c.method === "POST" && c.path === "/sessions")!.body as { provider: string; executionLocation?: string; model?: string; prompt: string };
  assert.equal(sessBody.provider, "codex");
  assert.equal(sessBody.executionLocation, undefined);
  assert.equal(sessBody.model, undefined);
  assert.ok(sessBody.prompt.includes("Analyze") && sessBody.prompt.includes("--sprite"));

  const outBeforeSide = ttyOut.output().length;
  ttyIn.emit("data", Buffer.from(`\x1b[200~${spriteBait}\x1b[201~/side Explain this log\r`));
  await waitUntil(() => ttyOut.output().slice(outBeforeSide).includes("Side answer [#1]"), "side answer");
  const sideBody = calls.find(c => c.method === "POST" && c.path === `/threads/${THREAD_UUID}/side`)!.body as { question: string };
  assert.ok(sideBody.question.includes("Explain this log") && sideBody.question.includes("--sprite"));

  const outBeforeQueue = ttyOut.output().length;
  ttyIn.emit("data", Buffer.from(`\x1b[200~${spriteBait}\x1b[201~/queue Follow-up check\r`));
  await waitUntil(() => ttyOut.output().slice(outBeforeQueue).includes("Queued next-turn follow-up"), "queue followup");
  const queueBody = calls.find(c => c.method === "POST" && c.path === "/sessions/sess-new/followups")!.body as { text: string };
  assert.ok(queueBody.text.includes("Follow-up check") && queueBody.text.includes("--sprite"));

  for (const [cmd, path, unconfirmedText, confirmedText] of [
    ["/pr-watch acme/infinite main 9 --confirm-pre-push\r", "/pr-watch", "for register PR watch", "Watching PR acme/infinite#9"],
    ["/side promote 1 --steer Apply\r", `/threads/${THREAD_UUID}/side/promote`, "for promote side answer", "Promoted side answer 1"],
    ["/rewind 1 --files --yes\r", `/threads/${THREAD_UUID}/rewind`, "for rewind thread", "Rewound thread"],
  ] as const) {
    const outBefore = ttyOut.output().length;
    ttyIn.emit("data", Buffer.from(cmd));
    await waitUntil(() => ttyOut.output().slice(outBefore).includes(unconfirmedText), `${cmd} lock`);
    const outBeforeRetry = ttyOut.output().length;
    ttyIn.emit("data", Buffer.from("/retry\r"));
    await waitUntil(() => ttyOut.output().slice(outBeforeRetry).includes(confirmedText), `${cmd} retry`);
    const postCalls = calls.filter(c => c.method === "POST" && c.path === path).slice(-2);
    assert.equal(postCalls.length, 2);
    assert.deepEqual(postCalls[0]!.body, postCalls[1]!.body);
  }
  ttyIn.emit("data", Buffer.from("\x04"));
  await runPromise;
});
