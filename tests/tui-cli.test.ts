import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { build } from "esbuild";
import { spawn, type IPty } from "node-pty";
import { runBoard } from "../packages/host/src/board-cli.js";
import { createClientApi } from "../packages/host/src/client-api.js";
import { handleClientCommand, implicitInteractiveTuiArgs, parseClientArgs } from "../packages/host/src/client.js";
import {
  executePendingMutation, fetchTuiHostSnapshot, parseExtendMinutes, parseSessionLaunchArgs, prepareHaltCommand,
  prepareLaunchMutation, preparePromptAnswerMutation, prepareSteerMutation, resolveDefaultProjectKey,
  runAccountsQuery, runDigestQuery, runUsageQuery, selectedProjectOf,
} from "../packages/host/src/tui-actions.js";
import { fetchProviderAccountsOptional, fetchSessionConversationSnapshot } from "../packages/host/src/tui-accounts.js";
import { validatePinnedSubmission } from "../packages/host/src/tui-helpers.js";
import { sameProjectTarget } from "../packages/host/src/tui-project-helpers.js";
import { createTuiInputParser } from "../packages/host/src/tui-input.js";
import { createObserverMemory, deriveOpenPrompt, evaluateFocusSteering, observeHostSnapshot } from "../packages/host/src/tui-observe.js";
import { renderTuiFrame } from "../packages/host/src/tui-render.js";
import { buildOverlayView, createInitialTuiState, reduceTuiInput } from "../packages/host/src/tui-state.js";
import { runInteractiveTui } from "../packages/host/src/tui-cli.js";
import type { TuiHostSnapshot, TuiOpenPrompt, TuiState } from "../packages/host/src/tui-types.js";
import { startHost, waitFor } from "./helpers.js";

function sampleSnapshot(): TuiHostSnapshot {
  const mId = "11111111-1111-4111-8111-111111111111";
  const tId = "22222222-2222-4222-8222-222222222222";
  return {
    machineLabel: "cloud-host",
    origin: "https://host.example.test",
    role: "owner",
    defaultTeamProvider: "claude",
    projects: [
      { key: "core", groupId: "core", groupName: "Core", repoProjectId: "core-repo", repoName: "Core repo", checkoutId: "core-repo", checkoutName: "Core repo", boundToCwd: true, primary: true, teamReady: true, sourceSummary: "github org/core@main @ a1b2c3d4" },
      { key: "docs", groupId: "docs", groupName: "Docs", repoProjectId: "docs-repo", repoName: "Docs repo", checkoutId: "docs-repo", checkoutName: "Docs repo", primary: false },
    ],
    board: {
      items: [
        { kind: "mission", id: mId, title: "Migrate auth boundary", groupId: "core", projectName: "Core", column: "needs-input", status: "needs-input", detail: "Choose token TTL", createdAt: "2026-12-12T00:00:00.000Z", updatedAt: "2026-12-12T00:05:00.000Z", subtasks: { total: 3, running: 1, done: 1 } },
        { kind: "team", id: tId, title: "Add rate limiter", groupId: "core", projectName: "Core", column: "working", status: "implementing", detail: "2 implementers active", createdAt: "2026-12-12T00:01:00.000Z", updatedAt: "2026-12-12T00:04:00.000Z" },
      ],
    },
    sessions: [],
    tasks: [
      { identity: `mission:${mId}`, kind: "mission", id: mId, title: "Migrate auth boundary", projectLabel: "Core", groupId: "core", bucket: "needs-input", status: "needs-input", detail: "Choose token TTL", progress: "1/3", updatedAt: "2026-12-12T00:05:00.000Z", needsInput: true },
      { identity: `team:${tId}`, kind: "team", id: tId, title: "Add rate limiter", projectLabel: "Core", groupId: "core", bucket: "working", status: "implementing", detail: "2 implementers active", updatedAt: "2026-12-12T00:04:00.000Z" },
    ],
    decisionQueue: [],
  };
}

function feedChunks(initial: TuiState, chunks: readonly string[], flushAtEnd = true) {
  const parse = createTuiInputParser();
  let state = initial;
  const effects = [];
  for (const chunk of chunks) {
    for (const token of parse(chunk)) {
      const next = reduceTuiInput(state, token);
      state = next.state;
      effects.push(...next.effects);
    }
  }
  if (flushAtEnd) {
    for (const token of parse.flush()) {
      const next = reduceTuiInput(state, token);
      state = next.state;
      effects.push(...next.effects);
    }
  }
  return { state, effects };
}

test("entry routing activates implicit TUI only in paired interactive TTYs, preserves inner slash flags, and bundles cleanly with esbuild", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "infinite-tui-entry-")));
  try {
    const pairedConfig = join(dir, "client.json");
    const missingConfig = join(dir, "missing.json");
    writeFileSync(pairedConfig, '{"origin":"https://host.example.test","token":"' + "k".repeat(40) + '"}\n', { mode: 0o600 });

    assert.equal(implicitInteractiveTuiArgs(["--client-config", pairedConfig], false), undefined);
    assert.equal(implicitInteractiveTuiArgs(["--client-config", missingConfig], true), undefined);
    assert.equal(implicitInteractiveTuiArgs(["--help"], true), undefined);
    assert.equal(implicitInteractiveTuiArgs(["--config", "server.json"], true), undefined);
    assert.equal(implicitInteractiveTuiArgs(["--client-config", pairedConfig, "--json"], true), undefined);
    assert.deepEqual(
      implicitInteractiveTuiArgs(["--client-config", pairedConfig, "--project", "core"], true),
      ["--client-config", pairedConfig, "--project", "core", "tui"],
    );

    const parsed = parseClientArgs(["tui", "--project", "core", "Audit", "webhooks"]);
    assert.equal(parsed.command, "tui");
    assert.equal(parsed.options["--project"], "core");
    assert.deepEqual(parsed.args, ["Audit", "webhooks"]);

    const haltParsed = parseClientArgs(["tui", "--json", "/halt", "off", "--keep-paused", "--host"]);
    assert.equal(haltParsed.command, "tui");
    assert.equal(haltParsed.options["--json"], true);
    assert.equal(haltParsed.options["--keep-paused"], undefined);
    assert.deepEqual(haltParsed.args, ["/halt", "off", "--keep-paused", "--host"]);

    const cancelParsed = parseClientArgs(["tui", "--json", "/cancel", "11111111", "--yes"]);
    assert.deepEqual(cancelParsed.args, ["/cancel", "11111111", "--yes"]);

    const separatedParsed = parseClientArgs(["tui", "--project", "core", "--", "--literal-prompt"]);
    assert.deepEqual(separatedParsed.args, ["--literal-prompt"]);

    assert.equal(await handleClientCommand(["--config", "tui", "serve"]), false);

    const bundled = await build({
      entryPoints: [resolve("packages/host/src/client-entry.ts")],
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      target: "node22",
      banner: { js: 'import { createRequire as bundleRequire } from "node:module"; const require = bundleRequire(import.meta.url);' },
    });
    writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
    const bundlePath = join(dir, "client-entry.js");
    writeFileSync(bundlePath, bundled.outputFiles[0]!.contents);
    const helpRun = spawnSync(process.execPath, [bundlePath], { encoding: "utf8" });
    assert.equal(helpRun.status, 0, helpRun.stderr);
    assert.ok(helpRun.stdout.includes("infinite tui [--project ID] [PROMPT]"));

    const homeDir = join(dir, "home");
    const installRun = spawnSync(process.execPath, [resolve("scripts/install-client.mjs")], {
      encoding: "utf8",
      env: { ...process.env, HOME: homeDir },
    });
    assert.equal(installRun.status, 0, installRun.stderr);
    const installedHelp = spawnSync(process.execPath, [join(homeDir, ".local", "bin", "infinite"), "--help"], {
      encoding: "utf8",
      env: { ...process.env, HOME: homeDir },
    });
    assert.equal(installedHelp.status, 0, installedHelp.stderr);
    assert.ok(installedHelp.stdout.includes("infinite tui [--project ID] [PROMPT]"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("input parser buffers split ESC before bracketed paste and reducer allows /discard and /status under pending mutation locks", () => {
  const base = createInitialTuiState(sampleSnapshot());

  const splitEscPaste = feedChunks(base, ["\x1b", "[20", "0~First line\r\nSecond line\x1b", "[201~"]);
  assert.equal(splitEscPaste.effects.length, 0);
  assert.equal(splitEscPaste.state.composer.text, "First line\nSecond line");

  const backslashNewline = feedChunks(base, ["Line one\\", "\rLine two"]);
  assert.equal(backslashNewline.effects.length, 0);
  assert.equal(backslashNewline.state.composer.text, "Line one\nLine two");

  const slashCompleted = feedChunks(base, ["/mi", "\t", "Ship feature\r"]);
  assert.deepEqual(slashCompleted.effects, [{ kind: "run-command", name: "mission", arg: "Ship feature" }]);
  assert.deepEqual(slashCompleted.state.composer.history, ["/mission Ship feature"]);

  const mentionFocused = feedChunks(base, ["@11111111", "\r"]);
  assert.equal(mentionFocused.effects.length, 1);
  assert.equal(mentionFocused.effects[0]?.kind, "focus-task");
  if (mentionFocused.effects[0]?.kind === "focus-task") {
    assert.equal(mentionFocused.effects[0].task.id, "11111111-1111-4111-8111-111111111111");
  }
  assert.equal(mentionFocused.state.composer.text, "");

  const lockedEmpty: TuiState = {
    ...base,
    pendingMutation: {
      requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      label: "start mission",
      endpoint: "/missions",
      method: "POST",
      body: { requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    },
  };
  const typedWhileLocked = feedChunks(lockedEmpty, ["extra"]);
  assert.equal(typedWhileLocked.state.composer.text, "");
  assert.equal(typedWhileLocked.effects.length, 0);
  assert.match(typedWhileLocked.state.statusNotice, /unconfirmed request/i);

  const slashDiscardWhileLocked = feedChunks(lockedEmpty, ["/discard\r"]);
  assert.deepEqual(slashDiscardWhileLocked.effects, [{ kind: "run-command", name: "discard", arg: "" }]);

  const slashStatusWhileLocked = feedChunks(lockedEmpty, ["/status\r"]);
  assert.deepEqual(slashStatusWhileLocked.effects, [{ kind: "run-command", name: "status", arg: "" }]);

  const disallowedCommandWhileLocked = feedChunks(lockedEmpty, ["/mission should-block\r"]);
  assert.equal(disallowedCommandWhileLocked.effects.length, 0);
  assert.match(disallowedCommandWhileLocked.state.statusNotice, /allowed commands/i);

  const retried = feedChunks(lockedEmpty, ["\r"]);
  assert.deepEqual(retried.effects, [{ kind: "retry-pending" }]);

  const discarded = feedChunks(lockedEmpty, ["\x1b"]);
  assert.deepEqual(discarded.effects, [{ kind: "discard-pending" }]);

  const submittingLock: TuiState = {
    ...lockedEmpty,
    pendingMutation: { ...lockedEmpty.pendingMutation!, phase: "submitting" },
  };
  const enterDuringSubmit = feedChunks(submittingLock, ["\r"]);
  assert.equal(enterDuringSubmit.effects.length, 0);

  const lockedWithLeftover: TuiState = {
    ...lockedEmpty,
    composer: { ...lockedEmpty.composer, text: "partial", cursor: 7 },
    pendingMutation: { ...lockedEmpty.pendingMutation!, phase: "uncertain" },
  };
  assert.equal(feedChunks(lockedWithLeftover, ["\r"]).effects.length, 0);
  const discardOverLeftover = feedChunks(lockedWithLeftover, ["/discard\r"]);
  assert.deepEqual(discardOverLeftover.effects, [{ kind: "run-command", name: "discard", arg: "" }]);
  assert.equal(discardOverLeftover.state.composer.text, "partial");

  const focusForPin = { kind: "mission" as const, id: "11111111-1111-4111-8111-111111111111", title: "Auth", projectLabel: "Core" };
  const promptA: TuiOpenPrompt = {
    kind: "mission",
    key: "mission:11111111:dec-a",
    missionId: focusForPin.id,
    decisionId: "dec-a",
    revision: 1,
    title: "Auth",
    question: "Question A?",
    options: ["Yes", "No"],
  };
  const promptB: TuiOpenPrompt = { ...promptA, key: "mission:11111111:dec-b", decisionId: "dec-b", question: "Question B?" };
  const startedTyping = feedChunks({ ...base, focus: focusForPin, openPrompt: promptA }, ["1"]).state;
  const swappedByPoll: TuiState = { ...startedTyping, openPrompt: promptB };
  const submittedAfterSwap = feedChunks(swappedByPoll, ["\r"]);
  assert.equal(submittedAfterSwap.effects[0]?.kind, "submit");
  if (submittedAfterSwap.effects[0]?.kind === "submit") {
    assert.equal(submittedAfterSwap.effects[0].pinnedPrompt?.key, promptA.key);
    assert.throws(
      () => validatePinnedSubmission(focusForPin, promptB, submittedAfterSwap.effects[0]!.kind === "submit" ? submittedAfterSwap.effects[0]!.pinnedPrompt : null, focusForPin),
      /changed or was resolved/i,
    );
  }

  const lockedPinnedAfterSwap: TuiState = {
    ...swappedByPoll,
    pendingMutation: { ...lockedEmpty.pendingMutation!, phase: "uncertain" },
  };
  const charByCharDiscard = feedChunks(lockedPinnedAfterSwap, ["/", "d", "i", "s", "c", "a", "r", "d", "\r"]);
  assert.deepEqual(charByCharDiscard.effects, [{ kind: "run-command", name: "discard", arg: "" }]);
  assert.equal(charByCharDiscard.state.composer.text, "1");
  assert.equal(charByCharDiscard.state.composer.pinnedContext?.openPrompt?.key, promptA.key);
});

test("renderer clamps narrow Unicode lines and observer separates agent reasons from host receipts while preserving pinned multi-decisions", () => {
  const snapshot = sampleSnapshot();
  const sampleProfile = {
    id: "claude-strong",
    label: "Claude Strong",
    provider: "claude" as const,
    model: "claude-opus-4-6",
    effort: "high" as const,
  };
  snapshot.focusedDetail = {
    kind: "goal",
    goal: {
      id: "33333333-3333-4333-8333-333333333333",
      projectId: "core-repo",
      title: "Latency \x1b[31m\u202espoof",
      objective: "Keep p95 under 40ms",
      successCriteria: "p95 < 40ms",
      reason: "Coordinator reported external staging dependency",
      nonGoals: [],
      allowedPaths: ["."],
      evidence: [],
      maxRuns: 3,
      maxMinutes: 60,
      deadlineAt: "2026-12-13T00:00:00.000Z",
      maxMembers: 12,
      memberCount: 2,
      parallelism: 2,
      revision: 2,
      status: "blocked",
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:06:00.000Z",
      lineup: {
        coordinator: sampleProfile,
        integrator: sampleProfile,
        reviewer: sampleProfile,
        implementers: [sampleProfile],
      },
      activeTeamId: "22222222-2222-4222-8222-222222222222",
      cycles: [
        {
          cycle: 1,
          goalRevision: 1,
          teamId: "22222222-2222-4222-8222-222222222222",
          status: "ready-for-review",
          class: "reviewed",
          memberCount: 2,
          startedAt: "2026-12-12T00:01:00.000Z",
          finishedAt: "2026-12-12T00:05:00.000Z",
          settledAt: "2026-12-12T00:05:00.000Z",
        },
      ],
      steering: [],
      events: [],
      outcomes: [],
    },
    verdicts: [
      {
        verdictId: "44444444-4444-4444-8444-444444444444",
        cycle: 1,
        teamId: "22222222-2222-4222-8222-222222222222",
        kind: "reviewed",
        head: "abcdef1234567890",
        at: "2026-12-12T00:05:00.000Z",
        label: "Agent assessment, provisional",
        result: "not-met",
        evaluatorResult: "not-met",
        differs: false,
        progress: 0.5,
        counts: { met: 1, notMet: 1, inconclusive: 0, pendingOwner: 0 },
        detail: "available",
        criteria: [],
      },
    ],
  };

  const memory = createObserverMemory();
  const focus = {
    kind: "goal" as const,
    id: "33333333-3333-4333-8333-333333333333",
    title: "Latency",
    projectLabel: "Core",
  };
  observeHostSnapshot(memory, snapshot, null, "2026-12-12T00:06:00.000Z");
  const firstObserved = observeHostSnapshot(memory, snapshot, focus, "2026-12-12T00:06:01.000Z");
  const receiptCells = firstObserved.filter(item => item.authority === "host-receipt");
  assert.ok(receiptCells.length > 0);
  assert.ok(receiptCells.every(item => !item.lines.some(line => line.includes("external staging dependency"))));
  assert.ok(
    firstObserved.some(
      item => item.authority === "agent-claim" && item.lines.some(line => line.includes("external staging dependency")),
    ),
  );
  assert.ok(firstObserved.some(item => item.authority === "evaluator-assessment" && /provisional evaluator assessment/i.test(item.headline)));
  assert.ok(firstObserved.every(item => !item.headline.includes("\x1b") && !item.headline.includes("\u202e")));
  assert.deepEqual(observeHostSnapshot(memory, snapshot, focus, "2026-12-12T00:06:02.000Z"), []);

  const multiDecisionSnapshot = sampleSnapshot();
  multiDecisionSnapshot.focusedDetail = {
    kind: "mission",
    mission: {
      id: "11111111-1111-4111-8111-111111111111",
      groupId: "core",
      groupName: "Core",
      repoProjectIds: ["core-repo"],
      title: "Migrate auth boundary",
      objective: "Migrate tokens",
      status: "needs-input",
      revision: 4,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:05:00.000Z",
      deadlineAt: "2026-12-13T00:00:00.000Z",
      maxMinutes: 60,
      subtasks: [],
      decisions: [
        { id: "dec-1", question: "First question?", options: ["A", "B"], createdAt: "2026-12-12T00:01:00.000Z" },
        { id: "dec-2", question: "Second question?", options: ["X", "Y"], createdAt: "2026-12-12T00:02:00.000Z" },
      ],
      steering: [],
      events: [],
    },
    progress: null,
  };
  const missionFocus = {
    kind: "mission" as const,
    id: "11111111-1111-4111-8111-111111111111",
    title: "Migrate auth boundary",
    projectLabel: "Core",
  };
  const pinnedSecond: TuiOpenPrompt = {
    kind: "mission",
    key: "mission:11111111-1111-4111-8111-111111111111:dec-2",
    missionId: "11111111-1111-4111-8111-111111111111",
    decisionId: "dec-2",
    revision: 4,
    title: "Migrate auth boundary",
    question: "Second question?",
    options: ["X", "Y"],
  };
  const derivedPinned = deriveOpenPrompt(multiDecisionSnapshot, missionFocus, pinnedSecond);
  assert.equal(derivedPinned?.kind, "mission");
  if (derivedPinned?.kind === "mission") {
    assert.equal(derivedPinned.decisionId, "dec-2");
  }
  const multiMemory = createObserverMemory();
  observeHostSnapshot(multiMemory, multiDecisionSnapshot, null, "2026-12-12T00:07:00.000Z");
  const observedPinned = observeHostSnapshot(multiMemory, multiDecisionSnapshot, missionFocus, "2026-12-12T00:07:01.000Z", derivedPinned);
  assert.ok(observedPinned.some(item => item.authority === "decision-needed" && item.headline === "Second question?"));

  const teamSessionSnapshot = sampleSnapshot();
  const teamMemberSession = {
    id: "77777777-1111-4111-8111-111111111111",
    status: "running" as const,
    provider: "claude" as const,
    title: "Implementer",
    projectId: "core-repo",
    cwd: "/workspace/core",
    createdAt: "2026-12-12T00:01:00.000Z",
    team: { runId: "22222222-2222-4222-8222-222222222222", memberId: "m1", revision: 1, role: "implementer" as const, title: "Impl" },
  };
  teamSessionSnapshot.sessions = [teamMemberSession];
  teamSessionSnapshot.focusedDetail = { kind: "session", session: teamMemberSession };
  const teamSessionState = {
    ...createInitialTuiState(teamSessionSnapshot),
    focus: { kind: "session" as const, id: teamMemberSession.id, title: "Implementer", projectLabel: "core-repo" },
  };
  assert.equal(evaluateFocusSteering(teamSessionState).ok, false);

  assert.equal(
    resolveDefaultProjectKey(
      [
        { key: "g1", groupId: "g1", groupName: "core", repoProjectId: "r1", repoName: "R1", checkoutId: "r1" },
        { key: "g2:core", groupId: "g2", groupName: "Other", repoProjectId: "r2", repoName: "R2", checkoutId: "core" },
      ],
      "core",
    ),
    "g2:core",
  );
  assert.throws(
    () =>
      resolveDefaultProjectKey(
        [
          { key: "g1", groupId: "g1", groupName: "Shared", repoProjectId: "r1", repoName: "Shared", checkoutId: "r1", boundToCwd: true, primary: true },
          { key: "g2", groupId: "g2", groupName: "Shared", repoProjectId: "r2", repoName: "Shared", checkoutId: "r2" },
        ],
        "Shared",
      ),
    /ambiguous/i,
  );
  assert.equal(
    sameProjectTarget(
      { key: "g1", groupId: "g1", groupName: "Core", repoProjectId: "r1", repoName: "R1", checkoutId: "c1" },
      { key: "g1", groupId: "g1", groupName: "Core", repoProjectId: "r1", repoName: "R1", checkoutId: "c2" },
    ),
    false,
  );
  assert.equal(selectedProjectOf({ selectedProjectKey: "", snapshot: sampleSnapshot() }), undefined);

  let state = createInitialTuiState(snapshot);
  state = { ...state, focus, transcript: firstObserved };
  state = feedChunks(state, ["한글🚀test"]).state;
  const narrow = renderTuiFrame(state, buildOverlayView(state), { columns: 38, rows: 14, color: false });
  assert.equal(narrow.plainLines.length, 14);
  assert.ok(narrow.cursorRow >= 1 && narrow.cursorRow <= 14);
  assert.ok(narrow.cursorCol >= 1 && narrow.cursorCol <= 39);

  const colored = renderTuiFrame(state, null, { columns: 90, rows: 20, color: true });
  assert.ok(colored.ansi.startsWith("\x1b[?2026h\x1b[H"));
  assert.ok(colored.ansi.endsWith("\x1b[?2026l"));
  assert.ok(colored.plainLines.some(line => line.includes("[provisional assessment]")));

  const boundMem = createObserverMemory(), boundFocus = { kind: "session" as const, id: "s-bound", title: "Long", projectLabel: "Core" };
  const mkBound = (off: number): TuiHostSnapshot => { const s = { id: "s-bound", status: "running" as const, provider: "claude" as const, title: "Long", projectId: "core-repo", cwd: "/srv/projects/example", createdAt: "2026-12-12T00:00:00.000Z" }; return { ...sampleSnapshot(), sessions: [s], focusedDetail: { kind: "session", session: s, conversationSnapshot: { sessionId: "s-bound", snapshotSequence: off + 1, mode: "snapshot", synchronized: true, messages: Array.from({ length: 20 }, (_, i) => ({ id: `m-${off + i}`, role: "assistant" as const, text: `line ${off + i}` })), activeTurn: null, pendingRequests: [{ promptId: 99, kind: "permission", title: "Allow?", options: [{ index: 1, label: "Allow", role: "accept" }], acceptsText: false, since: "2026-12-12T00:00:00.000Z" }], historyCursor: null, source: "transcript", available: true } } }; };
  observeHostSnapshot(boundMem, mkBound(0), null); for (let b = 0; b <= 600; b += 20) observeHostSnapshot(boundMem, mkBound(b), boundFocus);
  const fp = JSON.parse(boundMem.sessionFingerprints.get("s-bound") ?? "[]") as [string, string][];
  assert.ok(fp.length <= 512 && fp.some(([k]) => k === "status") && fp.some(([k]) => k === "pending:99") && observeHostSnapshot(boundMem, mkBound(600), boundFocus).length === 0);
});

test("mutations validate session answer receipts, preserve requestId across retry lease conflicts, pin decision revisions, and tag digest items", async () => {
  assert.equal(parseExtendMinutes("90m"), 90);
  assert.equal(parseExtendMinutes("2h"), 120);
  assert.throws(() => parseExtendMinutes("2m"), /5 and 1440/);

  const receivedMissionRequestIds: string[] = [];
  const leaseActions: string[] = [];
  const receivedAnswers: { leaseHeader?: string; body: { requestId: string; option: number } }[] = [];
  let failNextMission = true;
  let answerResultMode: "closed" | "changed" = "changed";
  let leaseConflict = false;
  let failStopWith502 = true;
  let remoteDenied = false;
  let unauthorizedMissions = false;
  let sessionIsTeamMember = false;
  let boardGroupsMode: "empty" | "one" | "swap-checkout" = "empty";
  let currentSwapCheckout = "checkout-a";
  let pendingGroupsGate: { started: () => void; release: Promise<void> } | null = null;
  const signalsByProject: string[] = [];
  let missionRevision = 3;
  const sessionId = "55555555-5555-4555-8555-555555555555";
  const missionId = "11111111-1111-4111-8111-111111111111";
  const leaseUuid = "99999999-9999-4999-8999-999999999999";

  const readJson = async (req: IncomingMessage) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    return raw ? JSON.parse(raw) : undefined;
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readJson(req);
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && req.url === "/api/missions") {
      if (unauthorizedMissions) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "Device token revoked" }));
        return;
      }
      receivedMissionRequestIds.push((body as { requestId: string }).requestId);
      if (failNextMission) {
        failNextMission = false;
        res.statusCode = 502;
        res.end(JSON.stringify({ error: "Upstream gateway timeout" }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ id: "66666666-6666-4666-8666-666666666666", title: "Shipped mission", status: "planning" }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/me") {
      res.end(JSON.stringify({ role: "owner", projects: [] }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/board") {
      res.end(JSON.stringify({ items: [] }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/sessions") {
      res.end(JSON.stringify({ sessions: [] }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/decision-queue") {
      res.end(JSON.stringify({ decisions: [] }));
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/api/projects/") && req.url.endsWith("/signals")) {
      signalsByProject.push(req.url);
      res.end(JSON.stringify({ id: "sig-1" }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/project-groups") {
      if (pendingGroupsGate) {
        const gate = pendingGroupsGate;
        pendingGroupsGate = null;
        gate.started();
        await gate.release;
      }
      if (boardGroupsMode === "swap-checkout") {
        res.end(
          JSON.stringify({
            groups: [
              {
                id: "g1",
                name: "Group 1",
                repos: [
                  {
                    projectId: currentSwapCheckout,
                    name: currentSwapCheckout,
                    path: "/home/dev/projects/repo",
                    checkouts: [{ projectId: currentSwapCheckout, name: currentSwapCheckout, path: "/home/dev/projects/repo", primary: true, teamReady: true }],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          groups: boardGroupsMode === "empty" ? [] : [{ id: "g1", name: "G1", repos: [] }],
        }),
      );
      return;
    }
    if (req.method === "GET" && req.url === `/api/missions/${missionId}`) {
      res.end(
        JSON.stringify({
          id: missionId,
          revision: missionRevision,
          decisions: [{ id: "dec-1", question: "TTL?", options: ["15m", "1h"], createdAt: "2026-12-12T00:00:00.000Z" }],
        }),
      );
      return;
    }
    if (req.method === "GET" && req.url === `/api/sessions/${sessionId}`) {
      res.end(
        JSON.stringify({
          id: sessionId,
          status: "running",
          provider: "codex",
          title: "Session",
          projectId: "core-repo",
          capabilities: { inputControl: 1 },
          ...(sessionIsTeamMember ? { team: { runId: "22222222-2222-4222-8222-222222222222", memberId: "m1", revision: 1, role: "implementer", title: "Impl" } } : {}),
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === `/api/sessions/${sessionId}/control`) {
      const action = (body as { action: string }).action;
      if (action === "claim" && leaseConflict) {
        res.statusCode = 409;
        res.end(JSON.stringify({ error: "Control held by another client" }));
        return;
      }
      leaseActions.push(action);
      res.end(JSON.stringify({ control: { id: leaseUuid, clientId: "cli", expiresAt: "2026-12-13T00:00:00.000Z" } }));
      return;
    }
    if (req.method === "POST" && req.url === `/api/sessions/${sessionId}/answer`) {
      const typed = body as { requestId: string; option: number };
      receivedAnswers.push({ leaseHeader: String(req.headers["x-infinite-control"] ?? ""), body: typed });
      res.end(JSON.stringify({ requestId: typed.requestId, state: "delivered", seq: 2, result: answerResultMode }));
      return;
    }
    if (req.method === "POST" && req.url === `/api/sessions/${sessionId}/stop`) {
      const typed = body as { requestId: string };
      if (failStopWith502) {
        failStopWith502 = false;
        res.statusCode = 502;
        res.end(JSON.stringify({ error: "Gateway timeout" }));
        return;
      }
      res.end(JSON.stringify({ requestId: typed.requestId, state: "delivered", seq: 3 }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/digest?windowHours=24") {
      res.end(
        JSON.stringify({
          generatedAt: "2026-12-12T01:00:00.000Z",
          windowHours: 24,
          since: "2026-12-11T01:00:00.000Z",
          counts: { "host-receipt": 1, "agent-claim": 1, "evaluator-assessment": 0, "owner-decision": 1 },
          items: [
            { at: "2026-12-12T00:50:00.000Z", kind: "host-receipt", scope: "project", entity: "team", title: "Check passed", summary: "exit 0" },
            { at: "2026-12-12T00:55:00.000Z", kind: "agent-claim", scope: "project", entity: "team", title: "Reviewer note", summary: "Looks ready" },
            { at: "2026-12-12T00:58:00.000Z", kind: "owner-decision", scope: "project", entity: "mission", title: "Owner answer", summary: "15m" },
          ],
        }),
      );
      return;
    }
    if (req.url === "/api/provider-accounts" || req.url === "/api/quota-pools/refresh") {
      if (remoteDenied) { res.statusCode = 403; res.end(JSON.stringify({ code: "remote-endpoint-denied", error: "This action is not available remotely" })); return; }
      const pool = { quotaPoolId: "codex-work", provider: "codex", label: "Codex Work", accountIds: ["work-codex"], status: req.method === "POST" ? "limited" : "available", source: "provider", windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 88, remainingPercent: 12, resetsAt: "2026-12-12T05:00:00.000Z" }], fetchedAt: "2026-12-12T00:00:00.000Z", staleAfterMs: 60000 };
      res.end(JSON.stringify({ accounts: [{ id: "work-codex", provider: "codex", label: "Work", kind: "subscription", quotaPoolId: "codex-work", continuationId: "cont-1", bindingVersion: 2, enabled: true, codexHomeMode: "shadow" }], instances: [{ id: "codex-main", provider: "codex", label: "Main", accountId: "work-codex", continuationId: "cont-1", quotaPoolId: "codex-work", enabled: true, default: true, models: ["gpt-5.4"] }], continuations: [{ id: "cont-1", provider: "codex", label: "Work Home", codexHomeMode: "shadow", sharedInstanceIds: ["codex-main"] }], quotaPools: [pool] })); return;
    }
    if (req.url === "/api/usage") {
      res.end(JSON.stringify({ period: { start: "2026-12-01", end: "2027-01-01" }, providers: {}, month: { start: "2026-12-01", end: "2027-01-01", spent: { usd: 0, unpriced: 0 }, previous: { usd: 0, unpriced: 0 }, plansUsd: 200, unmeasuredSessions: 0, partialSessions: 0 }, accounts: [{ id: "work-codex", label: "Work", provider: "codex", kind: "subscription", quotaPoolId: "codex-work", planUsd: 200, balance: null, quota: { quotaPoolId: "codex-work", provider: "codex", label: "Codex Work", accountIds: ["work-codex"], status: "available", source: "observed", windows: [{ id: "wk", kind: "weekly", label: "7d", usedPercent: 88, remainingPercent: 12 }], fetchedAt: "2026-12-12T00:00:00.000Z", staleAfterMs: 60000 } }] })); return;
    }
    if (req.url?.startsWith(`/api/sessions/${sessionId}/conversation-snapshot`)) {
      if (remoteDenied) { res.statusCode = 403; res.end(JSON.stringify({ code: "remote-endpoint-denied", error: "This action is not available remotely" })); return; }
      const after = Number(new URL(req.url, "http://127.0.0.1").searchParams.get("afterSequence") ?? "0");
      res.end(JSON.stringify(after >= 5 ? { sessionId, snapshotSequence: 6, mode: "delta", synchronized: true, messages: [{ id: "m2", role: "user", text: "Ship it", ts: "2026-12-12T00:02:00.000Z" }], activeTurn: null, pendingRequests: [], historyCursor: null, source: "transcript", available: true } : { sessionId, snapshotSequence: 5, mode: "snapshot", synchronized: true, messages: [{ id: "m1", role: "assistant", text: "Patch ready", ts: "2026-12-12T00:01:00.000Z" }], activeTurn: null, pendingRequests: [{ promptId: 9, kind: "permission", title: "Allow write?", options: [{ index: 1, label: "Allow", role: "accept" }], acceptsText: false, tool: "Bash", since: "2026-12-12T00:01:00.000Z" }], historyCursor: null, source: "transcript", available: true, commandOutput: { latestFrameSeq: 4, bufferedBytes: 512, frameCount: 3, truncated: false, updatedAt: "2026-12-12T00:01:00.000Z" } })); return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: "route-not-found" }));
  });

  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address() as { port: number };
  const api = createClientApi({ origin: `http://127.0.0.1:${address.port}`, token: "t".repeat(40) });

  try {
    const missionMutation = {
      requestId: "77777777-7777-4777-8777-777777777777",
      label: "start mission in Core",
      endpoint: "/missions",
      method: "POST" as const,
      body: { requestId: "77777777-7777-4777-8777-777777777777", groupId: "core", objective: "Verify retry" },
      onSuccessFocus: { kind: "mission" as const, projectLabel: "Core" },
    };

    const firstAttempt = await executePendingMutation(api, missionMutation);
    assert.equal(firstAttempt.kind, "uncertain");
    if (firstAttempt.kind !== "uncertain") throw new Error("Expected uncertain outcome");
    assert.equal(firstAttempt.mutation.requestId, missionMutation.requestId);

    const retryAttempt = await executePendingMutation(api, firstAttempt.mutation);
    assert.equal(retryAttempt.kind, "confirmed");
    assert.deepEqual(receivedMissionRequestIds, [missionMutation.requestId, missionMutation.requestId]);

    const sessionPrompt: TuiOpenPrompt = {
      kind: "session",
      key: `session:${sessionId}:3`,
      sessionId,
      promptId: 3,
      title: "Codex approval",
      question: "Allow running check?",
      options: [
        { index: 4, label: "Allow once", role: "accept" },
        { index: 9, label: "Deny", role: "reject" },
      ],
      acceptsText: false,
      terminalOnly: false,
    };

    const changedMutation = await preparePromptAnswerMutation(api, sessionPrompt, "2");
    const changedOutcome = await executePendingMutation(api, changedMutation);
    assert.equal(changedOutcome.kind, "refused");
    if (changedOutcome.kind === "refused") {
      assert.equal(changedOutcome.restoreDraft, "2");
      assert.match(changedOutcome.message, /prompt changed/i);
    }

    answerResultMode = "closed";
    leaseActions.length = 0;
    const closedMutation = await preparePromptAnswerMutation(api, sessionPrompt, "2");
    const closedOutcome = await executePendingMutation(api, closedMutation);
    assert.equal(closedOutcome.kind, "confirmed");
    assert.deepEqual(leaseActions, ["claim", "release"]);
    assert.equal(receivedAnswers.at(-1)?.leaseHeader, leaseUuid);
    assert.equal(receivedAnswers.at(-1)?.body.option, 9);

    const stopRequestId = "88888888-8888-4888-8888-888888888888";
    const stopFirst = await executePendingMutation(api, {
      requestId: stopRequestId,
      label: "stop session",
      endpoint: `/sessions/${sessionId}/stop`,
      method: "POST",
      body: { requestId: stopRequestId },
      sessionAction: { sessionId, kind: "stop" },
    });
    assert.equal(stopFirst.kind, "uncertain");
    if (stopFirst.kind !== "uncertain") throw new Error("Expected uncertain stop outcome");
    assert.equal(stopFirst.mutation.attempted, true);

    leaseConflict = true;
    const stopRetryConflict = await executePendingMutation(api, stopFirst.mutation);
    assert.equal(stopRetryConflict.kind, "uncertain");
    if (stopRetryConflict.kind === "uncertain") {
      assert.equal(stopRetryConflict.mutation.requestId, stopRequestId);
    }
    leaseConflict = false;

    const pinnedMissionPrompt: TuiOpenPrompt = {
      kind: "mission",
      key: `mission:${missionId}:dec-1`,
      missionId,
      decisionId: "dec-1",
      revision: 2,
      title: "Migrate auth",
      question: "TTL?",
      options: ["15m", "1h"],
    };
    missionRevision = 3;
    await assert.rejects(() => preparePromptAnswerMutation(api, pinnedMissionPrompt, "1"), /changed while you were composing/i);

    const haltPlan = await prepareHaltCommand(api, "core-repo", "off --keep-paused");
    assert.equal(haltPlan.kind, "mutation");
    if (haltPlan.kind === "mutation") {
      assert.equal((haltPlan.mutation.body as { keepPaused?: boolean }).keepPaused, true);
    }

    const digestCells = await runDigestQuery(api, 24);
    assert.equal(digestCells[0]?.authority, "system-notice");
    assert.equal(digestCells[1]?.authority, "host-receipt");
    assert.equal(digestCells[2]?.authority, "agent-claim");
    assert.equal(digestCells[3]?.authority, "owner-input");
    const acctView = await runAccountsQuery(api), acctRefresh = await runAccountsQuery(api, "refresh"), usageCell = await runUsageQuery(api);
    assert.ok(acctView.cell.lines.some(l => l.includes("work-codex") && l.includes("codexHome shadow")) && acctView.cell.lines.some(l => l.includes("88% used / 12% left") && l.includes("[provider]")));
    assert.equal(acctRefresh.providerAccounts.quotaPools[0]?.status, "limited");
    assert.ok(usageCell.lines.some(l => l.includes("work-codex")) && usageCell.lines.some(l => l.includes("88% used / 12% left") && l.includes("[observed]")));
    const tuiCfg = { origin: `http://127.0.0.1:${address.port}`, token: "t".repeat(40) }, sessFocus = { kind: "session" as const, id: sessionId, title: "Session", projectLabel: "core-repo" };
    const snap1 = await fetchTuiHostSnapshot(api, tuiCfg, join(tmpdir(), "client.json"), sessFocus);
    const obs1 = observeHostSnapshot(createObserverMemory(), snap1, sessFocus);
    assert.ok(obs1.some(c => c.authority === "decision-needed" && c.headline.includes("Allow write?")) && obs1.some(c => c.lines.includes("Patch ready")) && obs1.some(c => c.headline.includes("3 frames")));
    const snap2 = await fetchTuiHostSnapshot(api, tuiCfg, join(tmpdir(), "client.json"), sessFocus, snap1);
    assert.equal(snap2.focusedDetail?.kind === "session" ? snap2.focusedDetail.conversationSnapshot?.messages.map(m => m.id).join(",") : "", "m1,m2");
    assert.equal(await fetchSessionConversationSnapshot(api, "missing-session"), undefined);
    remoteDenied = true; assert.equal(await fetchSessionConversationSnapshot(api, sessionId, snap2.focusedDetail?.kind === "session" ? snap2.focusedDetail.conversationSnapshot : undefined), undefined);
    assert.equal(await fetchProviderAccountsOptional(api, acctView.providerAccounts), undefined); remoteDenied = false;
    const headerLine = renderTuiFrame({ ...createInitialTuiState(snap2), snapshot: { ...snap2, quotaPools: [acctRefresh.providerAccounts.quotaPools[0]!, { ...acctRefresh.providerAccounts.quotaPools[0]!, quotaPoolId: "claude-max", status: "available" }] } }, null, { columns: 140, rows: 20, color: false }).plainLines[0] ?? "";
    assert.ok(headerLine.includes("pool:codex-work LIMITED") && headerLine.includes("pool:claude-max 88%"));
    const parsedSess = parseSessionLaunchArgs("codex --account work-codex --instance codex-main Fix bug"), sessMut = await prepareLaunchMutation(api, createInitialTuiState(sampleSnapshot()), parsedSess.prompt, { mode: "session", ...parsedSess });
    assert.ok((sessMut.body as Record<string, unknown>).accountId === "work-codex" && (sessMut.body as Record<string, unknown>).providerInstanceId === "codex-main");

    const terminalOnlyPrompt: TuiOpenPrompt = { ...sessionPrompt, terminalOnly: true };
    await assert.rejects(() => preparePromptAnswerMutation(api, terminalOnlyPrompt, "1"), /\/attach/);

    const askMutation = await prepareLaunchMutation(api, createInitialTuiState(sampleSnapshot()), "Investigate this change", {
      mode: "ask",
      restoreDraft: "/ask Investigate this change",
    });
    assert.equal(askMutation.restoreDraftOnRefusal, "/ask Investigate this change");

    unauthorizedMissions = true;
    const retryAfterAuthChange = await executePendingMutation(api, { ...askMutation, attempted: true });
    assert.equal(retryAfterAuthChange.kind, "uncertain");
    if (retryAfterAuthChange.kind === "uncertain") {
      assert.equal(retryAfterAuthChange.mutation.requestId, askMutation.requestId);
    }
    unauthorizedMissions = false;

    sessionIsTeamMember = true;
    await assert.rejects(
      () => prepareSteerMutation(api, { kind: "session", id: sessionId, title: "Session", projectLabel: "core-repo" }, "hello"),
      /belongs to a mission or team/i,
    );
    sessionIsTeamMember = false;

    const boardAbort = new AbortController();
    boardGroupsMode = "empty";
    await assert.rejects(
      () => runBoard(api, { origin: `http://127.0.0.1:${address.port}`, token: "t".repeat(40) }, join(tmpdir(), "client.json"), {}, { signal: boardAbort.signal }),
      /no projects are available/i,
    );
    boardGroupsMode = "one";
    await assert.rejects(
      () => runBoard(api, { origin: `http://127.0.0.1:${address.port}`, token: "t".repeat(40) }, join(tmpdir(), "client.json"), { "--project": "missing" }, { signal: boardAbort.signal }),
      /unknown project id/i,
    );
    assert.equal(getEventListeners(boardAbort.signal, "abort").length, 0);

    boardGroupsMode = "swap-checkout";
    currentSwapCheckout = "checkout-a";
    const fakeIn = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => {}, setEncoding: () => {}, resume: () => {}, pause: () => {} }) as unknown as NodeJS.ReadableStream & { isTTY: boolean; setRawMode: (m: boolean) => void };
    let renderedRace = "";
    const fakeOut = Object.assign(new EventEmitter(), { isTTY: true, columns: 90, rows: 24, write: (c: string) => { renderedRace += String(c); return true; } }) as unknown as NodeJS.WritableStream & { isTTY: boolean; columns: number; rows: number };
    const tuiDone = runInteractiveTui(api, { origin: `http://127.0.0.1:${address.port}`, token: "t".repeat(40) }, join(tmpdir(), "client.json"), {}, [], {
      input: fakeIn,
      output: fakeOut,
      tty: true,
      color: false,
      pollIntervalMs: 60000,
    });
    await waitFor(async () => renderedRace, text => text.includes("checkout-a"));
    let notifyRefreshStarted!: () => void;
    let releaseRefresh!: () => void;
    const refreshStarted = new Promise<void>(r => { notifyRefreshStarted = r; });
    pendingGroupsGate = { started: notifyRefreshStarted, release: new Promise<void>(r => { releaseRefresh = r; }) };
    fakeIn.emit("data", "\x12");
    await refreshStarted;
    fakeIn.emit("data", "\x10\r/signal must-not-hit-checkout-b\r");
    currentSwapCheckout = "checkout-b";
    releaseRefresh();
    await waitFor(
      async () => renderedRace,
      text =>
        text.includes("Selected project changed before selection applied") &&
        text.includes("Select an enrolled project before recording a signal"),
    );
    fakeIn.emit("data", "\x15\x04");
    await tuiDone;
    assert.deepEqual(signalsByProject, []);
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
});

test("real PTY interactive workspace and non-TTY safety checks operate end to end against a live host", { timeout: 60000 }, async () => {
  const host = await startHost({ enableDemo: true });
  const ptys: IPty[] = [];
  try {
    const clientFile = join(host.root, "tui-client.json");
    writeFileSync(
      clientFile,
      JSON.stringify({ origin: host.origin, token: host.tokens.owner, projectId: "rehearsal" }),
      { mode: 0o600 },
    );
    const configObj = { origin: host.origin, token: host.tokens.owner, projectId: "rehearsal" };
    const api = createClientApi(configObj);

    let attachCalledInNonTty = false;
    process.exitCode = 0;
    await runInteractiveTui(api, configObj, clientFile, {}, ["/attach"], {
      tty: false,
      output: { write: () => true } as unknown as NodeJS.WritableStream,
      attachSession: async () => {
        attachCalledInNonTty = true;
      },
    });
    assert.equal(attachCalledInNonTty, false);
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;

    let multilineOut = "";
    await runInteractiveTui(
      api,
      configObj,
      clientFile,
      {},
      ["/signal First line\n/signal Second line that must stay inside first signal"],
      {
        tty: false,
        output: {
          write(chunk: string | Uint8Array) {
            multilineOut += String(chunk);
            return true;
          },
        } as unknown as NodeJS.WritableStream,
      },
    );
    assert.match(multilineOut, /Confirmed record signal/);
    const afterMultilineSignals = (await host.fetchApi("/projects/rehearsal/signals")).body.signals as { text?: string }[];
    assert.equal(afterMultilineSignals.length, 1);
    assert.ok(afterMultilineSignals[0]!.text?.includes("Second line that must stay inside first signal"));

    const stripAnsi = (raw: string) =>
      raw
        .replace(/\x1b\[\?[0-9;]*[a-zA-Z]/g, "")
        .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
        .replace(/\x1b\][^\x07]*\x07/g, "");

    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), resolve("packages/host/src/client-entry.ts"), "--client-config", clientFile],
      {
        cols: 110,
        rows: 30,
        cwd: host.root,
        env: { ...process.env, NO_COLOR: "1", TERM: "xterm-256color" },
      },
    );
    ptys.push(child);

    let rawOutput = "";
    let exitCode: number | null = null;
    child.onData(data => {
      rawOutput += data;
    });
    child.onExit(({ exitCode: code }) => {
      exitCode = code;
    });

    await waitFor(async () => stripAnsi(rawOutput), text => text.includes("Welcome to Infinite") && text.includes("[mission"));

    child.write("/");
    await waitFor(async () => stripAnsi(rawOutput), text => text.includes("Slash commands"));

    child.write("session demo Interactive TUI rehearsal\r");
    const sessions = await waitFor(
      async () => (await host.fetchApi("/sessions")).body.sessions as { id: string; title: string; status: string }[],
      list => list.length === 1 && list[0]!.status === "running",
      20000,
    );
    assert.equal(sessions[0]!.title, "Interactive TUI rehearsal");

    await waitFor(async () => stripAnsi(rawOutput), text => text.includes("Started session"));

    process.exitCode = 0;
    await runInteractiveTui(api, configObj, clientFile, {}, ["/cancel session --yes"], {
      tty: false,
      output: { write: () => true } as unknown as NodeJS.WritableStream,
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(((await host.fetchApi(`/sessions/${sessions[0]!.id}`)).body as { status: string }).status, "running");

    rawOutput = "";
    child.write("/attach\r");
    await waitFor(
      async () => stripAnsi(rawOutput),
      text => text.includes("Interactive TUI rehearsal") && text.includes("Live session connected"),
      20000,
    );

    rawOutput = "";
    child.write("\x1d");
    await waitFor(
      async () => stripAnsi(rawOutput),
      text => text.includes("Infinite") && text.includes("SESSION"),
      15000,
    );
    assert.equal(exitCode, null);

    child.write("/signal Verify standing inbox from interactive TUI\r");
    const signals = await waitFor(
      async () => (await host.fetchApi("/projects/rehearsal/signals")).body.signals as { text?: string }[],
      list => list.length === 2,
      15000,
    );
    assert.equal(signals[1]!.text, "Verify standing inbox from interactive TUI");

    child.write("\x04");
    await waitFor(async () => exitCode, code => code !== null, 15000);
    assert.equal(exitCode, 0);

    const stillRunning = (await host.fetchApi(`/sessions/${sessions[0]!.id}`)).body as { status: string };
    assert.equal(stillRunning.status, "running");
  } finally {
    process.exitCode = 0;
    for (const pty of ptys) {
      try {
        pty.kill("SIGKILL");
      } catch {}
    }
    await host.stop();
  }
});
