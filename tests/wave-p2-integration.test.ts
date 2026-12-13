import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { hiveClusters } from "../apps/web/src/swarm/Hive.js";
import { buildFrames, mentionsIn, safeImage, sanitizeRemoteFrame, steerRequestId } from "../apps/web/src/swarm/SwarmTimelineAndBoard.js";
import { buildSwarm, habitatOf, hostReceipt, modelFamily, safePreviewUrl } from "../apps/web/src/swarm/model.js";
import { ThreadService } from "../packages/host/src/threads.js";
import { TurnCheckpointService } from "../packages/host/src/turn-checkpoints.js";
import { renderComposerPromptWithChips, shouldAutoFoldPaste } from "../packages/host/src/wave-p2-types.js";
import { inProcessHost, waitFor } from "./helpers.js";

function initGitProject(dir: string): (args: string[]) => string {
  const git = (args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test Developer"]);
  git(["config", "user.email", "dev@example.invalid"]);
  mkdirSync(join(dir, "subdir"), { recursive: true });
  writeFileSync(join(dir, "app.ts"), "export const version = 1;\n");
  writeFileSync(join(dir, "subdir", "nested.ts"), "export const nested = true;\n");
  writeFileSync(join(dir, "README.md"), "# Demo Project\n");
  git(["add", "app.ts", "subdir/nested.ts", "README.md"]);
  git(["commit", "-m", "initial commit"]);
  return git;
}

function writeIdleBracketedAgent(dir: string) {
  const scriptPath = join(dir, "idle-agent.mjs");
  writeFileSync(
    scriptPath,
    [
      'process.stdout.write("\\x1b[?2004hReady > ");',
      'process.stdin.setEncoding("utf8");',
      'let buf = "";',
      'process.stdin.on("data", chunk => {',
      '  buf += chunk;',
      '  if (buf.includes("\\r") || buf.includes("\\n")) {',
      '    const bytes = Buffer.byteLength(buf, "utf8");',
      '    buf = "";',
      '    process.stdout.write(`\\nAck (${bytes} bytes)\\nReady > `);',
      '  }',
      '});',
      'process.on("SIGTERM", () => process.exit(0));',
      'setInterval(() => {}, 60000);',
    ].join("\n"),
    "utf8",
  );
  return {
    command: process.execPath,
    args: [scriptPath],
  };
}

test("Wave P2 HTTP integration: turn checkpoints, subdirectory checkout isolation, scoped Edit from here rewind + live session relaunch, read-only /side + Add to chat, >=32 KiB folded paste delivery, and PR Watch", { timeout: 60_000 }, async t => {
  let git!: (args: string[]) => string;
  let host: Awaited<ReturnType<typeof inProcessHost>>;
  try {
    host = await inProcessHost({
      configure(config) {
        const helperDir = join(config.stateDir, "..", "agent-bin");
        mkdirSync(helperDir, { recursive: true, mode: 0o700 });
        config.agents = { demo: writeIdleBracketedAgent(helperDir) };
        config.attention = { idleAfterMs: 300, limitConfirmMs: 30_000, hooks: { claude: false, codex: false } };
        git = initGitProject(config.projects[0]!.path);
      },
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "EADDRINUSE" || code === "EADDRNOTAVAIL") {
      t.skip(`loopback listen unavailable (${code})`);
      return;
    }
    throw error;
  }

  try {
    const projectPath = host.config.projects[0]!.path;
    const projectId = host.config.projects[0]!.id;

    const sessionId = randomUUID();
    const createRes = await host.fetchApi("/sessions", "owner", {
      requestId: sessionId,
      provider: "demo",
      projectId,
      title: "Wave P2 Thread",
      prompt: "Update app.ts",
    });
    assert.equal(createRes.status, 201);
    const threadId = createRes.body.threadId as string;
    assert.equal(threadId, sessionId);

    await waitFor(
      async () => (await host.fetchApi(`/sessions/${sessionId}`, "owner")).body as { status: string; attention?: { state: string } },
      s => s.status === "running" && s.attention?.state !== "working",
      15_000,
    );

    const policyRes = await host.fetchApi(`/threads/${threadId}`, "owner", {
      autoRotateEnabled: false,
      objectiveHeader: {
        objective: "Keep public API intact",
        acceptedConstraints: ["Zero comments", "No API keys"],
      },
    }, {}, "PUT");
    assert.equal(policyRes.status, 200);
    assert.equal(policyRes.body.autoRotateEnabled, false);
    assert.deepEqual(policyRes.body.objectiveHeader.acceptedConstraints, ["Zero comments", "No API keys"]);

    const oversizedHeaderRes = await host.fetchApi(`/threads/${threadId}`, "owner", {
      objectiveHeader: {
        objective: "x".repeat(4_000),
        acceptedConstraints: Array.from({ length: 32 }, (_, idx) => `${idx}-${"c".repeat(950)}`),
        activeFiles: Array.from({ length: 34 }, (_, idx) => `dir/${idx}/${"f".repeat(950)}.ts`),
      },
    }, {}, "PUT");
    assert.equal(oversizedHeaderRes.status, 400);

    const largePaste = Array.from({ length: 600 }, (_, idx) => `log line ${idx}: ${"payload-".repeat(8)}`).join("\n");
    assert.equal(shouldAutoFoldPaste(largePaste), true);
    const expandedPrompt = renderComposerPromptWithChips("Summarize this folded log", [{
      id: "paste-1",
      kind: "folded-paste",
      label: "600 lines",
      content: largePaste,
      byteLength: Buffer.byteLength(largePaste, "utf8"),
    }]);
    assert.ok(Buffer.byteLength(expandedPrompt, "utf8") >= 36_000);

    const directInputRes = await host.fetchApi(`/threads/${threadId}/input`, "owner", {
      requestId: randomUUID(),
      text: expandedPrompt,
      submit: true,
    });
    assert.equal(directInputRes.status, 200);

    const haltRes = await host.fetchApi("/halt", "owner", {
      requestId: randomUUID(),
      scope: "project",
      projectId,
      reason: "Hold queue while testing large paste enqueue",
    });
    assert.equal(haltRes.status, 200);

    const largeFollowUpRes = await host.fetchApi(`/threads/${threadId}/followups`, "owner", {
      requestId: randomUUID(),
      revision: 1,
      text: expandedPrompt,
      mode: "queue",
    });
    assert.equal(largeFollowUpRes.status, 201);

    await host.fetchApi("/halt/release", "owner", {
      requestId: randomUUID(),
      scope: "project",
      projectId,
      attestation: "Verified large follow-up enqueue",
    });

    await waitFor(
      async () => (await host.fetchApi(`/sessions/${sessionId}`, "owner")).body as { status: string; attention?: { state: string } },
      s => s.status === "running" && s.attention?.state !== "working",
      15_000,
    );

    const baseCapRes = await host.fetchApi(`/threads/${threadId}/checkpoints/capture`, "owner", {
      turnIndex: 1,
      phase: "baseline",
    });
    assert.equal(baseCapRes.status, 201);

    writeFileSync(join(projectPath, "app.ts"), "export const version = 2;\n");
    writeFileSync(join(projectPath, "added-in-turn.ts"), "export const extra = true;\n");

    const postCapRes = await host.fetchApi(`/threads/${threadId}/checkpoints/capture`, "owner", {
      turnIndex: 1,
      phase: "post",
    });
    assert.equal(postCapRes.status, 201);
    assert.equal(git(["log", "--oneline"]).split("\n").length, 1);

    writeFileSync(join(projectPath, "owner-notes.txt"), "keep owner notes across turn rewind\n");

    const diffRes = await host.fetchApi(`/threads/${threadId}/checkpoints/1/diff`, "owner");
    assert.equal(diffRes.status, 200);
    assert.deepEqual(
      (diffRes.body.files as { path: string }[]).map(f => f.path).sort(),
      ["added-in-turn.ts", "app.ts"],
    );

    const sideAskRes = await host.fetchApi(`/threads/${threadId}/side`, "owner", {
      requestId: randomUUID(),
      question: "What is inside app.ts right now?",
    });
    assert.equal(sideAskRes.status, 201);
    assert.equal(sideAskRes.body.sideChat.readOnlyVerified, true);
    assert.match(sideAskRes.body.turn.text as string, /version = 2/);

    const promoteRes = await host.fetchApi(`/threads/${threadId}/side/promote`, "owner", {
      requestId: randomUUID(),
      sideTurnId: sideAskRes.body.turn.id as string,
      mode: "queue",
      note: "Apply this finding",
    });
    assert.equal(promoteRes.status, 200);

    const secondSessionId = randomUUID();
    const secondSessionRes = await host.fetchApi("/sessions", "owner", {
      requestId: secondSessionId,
      provider: "demo",
      projectId,
      cwd: "subdir",
      title: "Subdirectory Sibling Session",
      prompt: "",
    });
    assert.equal(secondSessionRes.status, 201);

    const blockedRewindRes = await host.fetchApi(`/threads/${threadId}/rewind`, "owner", {
      requestId: randomUUID(),
      turnIndex: 1,
      mode: "conversation-and-files",
    });
    assert.equal(blockedRewindRes.status, 409);
    assert.equal(readFileSync(join(projectPath, "app.ts"), "utf8"), "export const version = 2;\n");

    await host.fetchApi(`/sessions/${secondSessionId}/stop`, "owner", {
      requestId: randomUUID(),
    });
    await waitFor(
      async () => (await host.fetchApi(`/sessions/${secondSessionId}`, "owner")).body as { status: string },
      s => s.status === "exited",
      10_000,
    );
    await waitFor(
      async () => (await host.fetchApi(`/sessions/${sessionId}`, "owner")).body as { status: string; attention?: { state: string } },
      s => s.status === "running" && s.attention?.state !== "working",
      15_000,
    );

    const rewindRes = await host.fetchApi(`/threads/${threadId}/rewind`, "owner", {
      requestId: randomUUID(),
      turnIndex: 1,
      mode: "conversation-and-files",
    });
    assert.equal(rewindRes.status, 200);
    assert.match(rewindRes.body.summary as string, /^\[host receipt\]/);
    assert.ok((rewindRes.body.invalidatedCheckpointIds as string[]).length >= 2);
    assert.notEqual(rewindRes.body.sessionId, sessionId);
    assert.equal(readFileSync(join(projectPath, "app.ts"), "utf8"), "export const version = 1;\n");
    assert.equal(existsSync(join(projectPath, "added-in-turn.ts")), false);
    assert.equal(readFileSync(join(projectPath, "owner-notes.txt"), "utf8"), "keep owner notes across turn rewind\n");

    const rewoundThread = await host.fetchApi(`/threads/${threadId}`, "owner");
    assert.equal(rewoundThread.status, 200);
    assert.equal(rewoundThread.body.turns.length, 0);
    assert.equal(rewoundThread.body.activeSessionId, rewindRes.body.sessionId);

    const listedCheckpoints = await host.fetchApi(`/threads/${threadId}/checkpoints`, "owner");
    assert.equal(listedCheckpoints.status, 200);
    assert.equal(listedCheckpoints.body.checkpoints[0]?.stale, true);

    const watchRes = await host.fetchApi("/pr-watch", "owner", {
      requestId: randomUUID(),
      projectId,
      threadId,
      repoSlug: "acme/infinite",
      branch: "feat/wave-p2",
      prNumber: 488,
      prePushConfirmed: false,
    });
    assert.equal(watchRes.status, 201);
    assert.equal(watchRes.body.prePushConfirmed, false);
    assert.equal(watchRes.body.maxCommentWakes, 10);

    const confirmRes = await host.fetchApi(`/pr-watch/${watchRes.body.id as string}/confirm-pre-push`, "owner", {
      confirmed: true,
    });
    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.body.prePushConfirmed, true);

    const timelineRes = await host.fetchApi("/swarm/timeline", "owner");
    assert.equal(timelineRes.status, 200);
    assert.ok(Array.isArray(timelineRes.body.frames));
    assert.ok(Array.isArray(timelineRes.body.screenshots));

    const delWatch = await host.fetchApi(`/pr-watch/${watchRes.body.id as string}`, "owner", undefined, {}, "DELETE");
    assert.equal(delWatch.status, 200);

    await host.fetchApi(`/sessions/${rewoundThread.body.activeSessionId as string}/stop`, "owner", {
      requestId: randomUUID(),
    });
  } finally {
    await host.stop();
  }
});

test("Wave P2 Swarm Hive model: non-overlapping axial lattice, Habitat Capsules, [agent claim] vs [host receipt] Honesty Rings, URL sanitization, and Timeline Scrubber frames", () => {
  const now = Date.parse("2026-12-13T12:00:00.000Z");
  mkdirSync("/tmp/infinite-hive-test", { recursive: true });

  assert.equal(modelFamily("claude", "claude-opus-5-5"), "claude");
  assert.equal(modelFamily("codex", "gpt-6.3-astra"), "codex");
  assert.equal(modelFamily("antigravity", "gemini-4-neon"), "gemini");

  assert.equal(safePreviewUrl("javascript:alert(1)"), undefined);
  assert.equal(safePreviewUrl("data:text/html,boom"), undefined);
  assert.equal(safePreviewUrl("https://example.org/preview"), undefined);
  assert.equal(safePreviewUrl("https://user:pass@sp-solo-1-acme.sprites.app"), undefined);
  assert.equal(safePreviewUrl("https://sp-solo-1-acme.sprites.app"), "https://sp-solo-1-acme.sprites.app");
  assert.equal(safePreviewUrl("http://192.0.2.20:8080/preview"), "http://192.0.2.20:8080/preview");
  assert.equal(safeImage("//evil.example/x.png"), undefined);
  assert.equal(safeImage("/\\evil.example/x.png"), undefined);
  assert.equal(safeImage("/api/screenshots/1.png"), "/api/screenshots/1.png");

  const sleepingSpriteSession = {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "claude" as const,
    projectId: "proj",
    title: "Solo Sprite Sandbox",
    cwd: "/home/dev/projects/infinite",
    createdAt: "2026-12-13T11:50:00.000Z",
    status: "running" as const,
    executionLocation: "sprite" as const,
    spriteName: "sp-solo-1",
    execution: {
      location: "sprite" as const,
      state: "warm" as const,
      spriteName: "sp-solo-1",
      previewUrl: "https://sp-solo-1-acme.sprites.app",
      idleCostPerHourUsd: 0,
      checkpoint: { id: "ckpt-1", capturedAt: "2026-12-13T11:55:00.000Z" },
    },
  };
  const spriteHabitat = habitatOf(sleepingSpriteSession);
  assert.deepEqual(spriteHabitat, {
    kind: "sprite",
    state: "asleep",
    spriteName: "sp-solo-1",
    previewUrl: undefined,
  });

  const claimedTeam = {
    id: "22222222-2222-4222-8222-222222222222",
    projectId: "proj",
    provider: "claude",
    title: "Unverified Claim Run",
    objective: "Implement feature A",
    status: "merged" as const,
    revision: 1,
    createdAt: "2026-12-13T11:40:00.000Z",
    updatedAt: "2026-12-13T11:58:00.000Z",
    baseCommit: "a".repeat(40),
    members: [
      {
        memberId: "m-1",
        sessionId: "33333333-3333-4333-8333-333333333333",
        role: "implementer",
        revision: 1,
        title: "Worker A",
        status: "reported",
        provider: "codex",
        modelProfile: { label: "Astra 6.3", tier: "strong" as const },
        reportedAt: "2026-12-13T11:57:00.000Z",
      },
    ],
    tasks: [{ id: "t-1", title: "Slice A", status: "integrated" as const, paths: ["src/a.ts"], memberId: "m-1" }],
    checks: [{ status: "passed" as const, revision: 1 }],
    decisions: [],
  };

  const verifiedTeam = {
    ...claimedTeam,
    id: "44444444-4444-4444-8444-444444444444",
    title: "Verified Receipt Run",
    status: "delivering" as const,
    checks: [{ status: "passed" as const, revision: 1 }],
    review: { revision: 1, verdict: "approved" as const },
    members: [
      {
        ...claimedTeam.members[0]!,
        memberId: "m-2",
        sessionId: "55555555-5555-4555-8555-555555555555",
        status: "reported",
      },
      {
        memberId: "m-dl",
        sessionId: "66666666-6666-4666-8666-666666666666",
        role: "delivery",
        revision: 1,
        title: "Delivery Agent",
        status: "reported",
        provider: "claude",
        reportedAt: "2026-12-13T11:59:00.000Z",
      },
    ],
  };

  const swarmModel = buildSwarm({
    sessions: [
      sleepingSpriteSession,
      {
        id: "55555555-5555-4555-8555-555555555555",
        provider: "codex",
        projectId: "proj",
        title: "Worker B",
        cwd: "/home/dev/projects/infinite",
        createdAt: "2026-12-13T11:41:00.000Z",
        status: "exited",
      },
    ],
    teams: [claimedTeam, verifiedTeam],
    missions: [],
    now,
  });

  const claimedUnit = [...swarmModel.quiet, ...swarmModel.live.flatMap(s => s.kind === "solo" ? [] : s.units)]
    .find(u => u.id === claimedTeam.id)!;
  const verifiedUnit = [...swarmModel.quiet, ...swarmModel.live.flatMap(s => s.kind === "solo" ? [] : s.units)]
    .find(u => u.id === verifiedTeam.id)!;

  assert.equal(claimedUnit.receipt, false);
  assert.equal(verifiedUnit.receipt, true);
  if ("agents" in verifiedUnit) {
    const imAgent = verifiedUnit.agents.find(a => a.id === "m-2");
    const dlAgent = verifiedUnit.agents.find(a => a.id === "m-dl");
    assert.equal(imAgent?.honesty, "host-receipt");
    assert.equal(dlAgent?.honesty, "agent-claim");
  }

  const clusters = hiveClusters(swarmModel.live, []);
  assert.ok(clusters.length >= 1);
  for (const cluster of clusters) {
    const coords = cluster.cells.map(c => `${c.q},${c.r}`);
    assert.equal(new Set(coords).size, coords.length);
  }

  const sanitizedRemote = sanitizeRemoteFrame({
    id: "f-1",
    seq: 0,
    at: "2026-12-13T11:59:30.000Z",
    kind: "verdict",
    authority: "host-receipt",
    swarmId: verifiedTeam.id,
    summary: "Remote verdict frame",
    previewUrl: "javascript:alert(1)",
    screenshotUrl: "//evil.example/shot.png",
  });
  assert.equal(sanitizedRemote?.authority, "agent-claim");
  assert.equal(sanitizedRemote?.previewUrl, undefined);
  assert.equal(sanitizedRemote?.screenshotUrl, undefined);

  assert.deepEqual(mentionsIn("Paging @swarm-hive-ui and @Coordinator plus @all!"), ["swarm-hive-ui", "coordinator", "all"]);
  assert.equal(steerRequestId(claimedTeam.id, 1, "@m-1 check types"), steerRequestId(claimedTeam.id, 1, "@m-1 check types"));

  const frames = buildFrames({
    teams: [claimedTeam, verifiedTeam],
    sessions: [sleepingSpriteSession],
    entries: {},
    remote: [],
  });
  assert.ok(frames.some(f => f.kind === "brief-posted"));
  assert.ok(frames.some(f => f.kind === "sprite-forked"));
  assert.ok(frames.some(f => f.kind === "sprite-slept"));
  assert.ok(frames.some(f => f.kind === "verdict" && f.authority === "agent-claim"));
  assert.equal(hostReceipt(true, [{ status: "passed", phase: "verify" }]), true);
  assert.equal(hostReceipt(true, [{ status: "passed", phase: "verify", stale: true }]), false);
});

test("Wave P2 automatic session turn checkpoints and atomic rewind recovery when worker relaunch fails", { timeout: 60_000 }, async t => {
  let projectDir = "";
  let host: Awaited<ReturnType<typeof inProcessHost>>;
  try {
    host = await inProcessHost({
      configure(config) {
        projectDir = config.projects[0]!.path;
        const helperDir = join(config.stateDir, "..", "edit-agent-bin");
        mkdirSync(helperDir, { recursive: true, mode: 0o700 });
        const scriptPath = join(helperDir, "editing-agent.mjs");
        writeFileSync(
          scriptPath,
          [
            'import { writeFileSync } from "node:fs";',
            'import { join } from "node:path";',
            'const initial = process.argv[2] ?? "";',
            'let step = 0;',
            'const applyTurn = text => {',
            '  step += 1;',
            '  writeFileSync(join(process.cwd(), "app.ts"), `export const version = ${step + 1};\\n`);',
            '  writeFileSync(join(process.cwd(), `auto-turn-${step}.txt`), `${text.trim()}\\n`);',
            '  process.stdout.write(`\\nCompleted turn ${step}\\nReady > `);',
            '};',
            'process.stdout.write("\\x1b[?2004h");',
            'if (initial.trim()) applyTurn(initial); else process.stdout.write("Ready > ");',
            'process.stdin.setEncoding("utf8");',
            'let buf = "";',
            'process.stdin.on("data", chunk => {',
            '  buf += chunk;',
            '  if (buf.includes("\\r") || buf.includes("\\n")) {',
            '    const cleaned = buf.replace(/\\x1b\\[20[01]~/g, "").trim();',
            '    buf = "";',
            '    if (cleaned) applyTurn(cleaned);',
            '  }',
            '});',
            'process.on("SIGTERM", () => process.exit(0));',
            'setInterval(() => {}, 60000);',
          ].join("\n"),
          "utf8",
        );
        config.agents = { demo: { command: process.execPath, args: [scriptPath, "{prompt}"] } };
        config.attention = { idleAfterMs: 250, limitConfirmMs: 30_000, hooks: { claude: false, codex: false } };
        initGitProject(projectDir);
      },
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "EADDRINUSE" || code === "EADDRNOTAVAIL") {
      t.skip(`loopback listen unavailable (${code})`);
      return;
    }
    throw error;
  }

  try {
    const projectId = host.config.projects[0]!.id;
    const sessionId = randomUUID();
    const created = await host.fetchApi("/sessions", "owner", {
      requestId: sessionId,
      provider: "demo",
      projectId,
      title: "Auto Checkpoints Session",
      prompt: "first automatic edit",
    });
    assert.equal(created.status, 201);
    await waitFor(
      async () => (await host.fetchApi(`/sessions/${sessionId}`, "owner")).body as { status: string; attention?: { state: string } },
      s => s.status === "running" && s.attention?.state !== "working" && existsSync(join(projectDir, "auto-turn-1.txt")),
      15_000,
    );

    const secondInput = await host.fetchApi(`/sessions/${sessionId}/input`, "owner", {
      requestId: randomUUID(),
      text: "second automatic edit",
      submit: true,
    });
    assert.equal(secondInput.status, 200);
    await waitFor(
      async () => (await host.fetchApi(`/sessions/${sessionId}`, "owner")).body as { status: string; attention?: { state: string } },
      s => s.status === "running" && s.attention?.state !== "working" && existsSync(join(projectDir, "auto-turn-2.txt")),
      15_000,
    );

    const listed = await host.fetchApi(`/threads/${sessionId}/checkpoints`, "owner");
    assert.equal(listed.status, 200);
    const checkpoints = listed.body.checkpoints as { turnIndex: number; postTurnCommit?: string; turnFiles: { path: string; status: string }[] }[];
    assert.equal(checkpoints.length, 2);
    assert.ok(checkpoints[0]?.postTurnCommit);
    assert.ok(checkpoints[1]?.postTurnCommit);
    assert.ok(checkpoints[1]!.turnFiles.some(file => file.path === "auto-turn-2.txt"));

    const secondTurnIndex = checkpoints[1]!.turnIndex;
    const diffSecond = await host.fetchApi(`/threads/${sessionId}/checkpoints/${secondTurnIndex}/diff`, "owner");
    assert.equal(diffSecond.status, 200);
    assert.ok((diffSecond.body.files as { path: string }[]).some(f => f.path === "auto-turn-2.txt"));

    const rewindSecond = await host.fetchApi(`/threads/${sessionId}/rewind`, "owner", {
      requestId: randomUUID(),
      turnIndex: secondTurnIndex,
      mode: "conversation-and-files",
    });
    assert.equal(rewindSecond.status, 200);
    assert.equal(existsSync(join(projectDir, "auto-turn-2.txt")), false);
    assert.equal(existsSync(join(projectDir, "auto-turn-1.txt")), true);
    assert.equal(readFileSync(join(projectDir, "app.ts"), "utf8"), "export const version = 2;\n");

    const rollbackStateDir = join(host.config.stateDir, "..", "atomic-rollback-state");
    const rollbackProjectDir = join(host.config.stateDir, "..", "atomic-rollback-repo");
    mkdirSync(rollbackStateDir, { recursive: true });
    mkdirSync(rollbackProjectDir, { recursive: true });
    initGitProject(rollbackProjectDir);
    const key = Buffer.alloc(32, 9);
    const threads = new ThreadService({ stateDir: rollbackStateDir, projects: [{ id: "p1", name: "P1", path: rollbackProjectDir }] }, key);
    const cpSvc = new TurnCheckpointService(rollbackStateDir, key);
    const tid = randomUUID();
    threads.ensureThreadForSession({
      id: tid, threadId: tid, provider: "claude", projectId: "p1", title: "Atomic", cwd: rollbackProjectDir,
      createdAt: "2026-12-13T10:00:00.000Z", status: "running", contextVersion: 0, context: "", initialPrompt: "turn 1",
    });
    await cpSvc.captureBaseline({ threadId: tid, sessionId: tid, projectId: "p1", cwd: rollbackProjectDir, turnIndex: 1 });
    writeFileSync(join(rollbackProjectDir, "app.ts"), "export const version = 99;\n");
    await cpSvc.capturePostTurn({ threadId: tid, sessionId: tid, turnIndex: 1, cwd: rollbackProjectDir });

    await assert.rejects(
      () => cpSvc.rewind(tid, { requestId: randomUUID(), turnIndex: 1, mode: "conversation-and-files" }, {
        sessionId: tid,
        canRollbackConversation: () => true,
        checkCheckoutIsolation: () => ({ isolated: true }),
        rollbackConversation: async (threadId, turnIndex) => {
          await threads.rollbackForRewind(threadId, turnIndex, "Rewind failed relaunch test", {
            relaunch: true,
            requestId: randomUUID(),
            hooks: {
              getProject: id => (id === "p1" ? { id: "p1", name: "P1", path: rollbackProjectDir } : undefined),
              stopSession: async () => {},
              launchSession: async () => { throw new Error("simulated launch failure"); },
              deliverInput: async () => {},
            },
          });
        },
      }),
      /simulated launch failure/,
    );
    assert.equal(readFileSync(join(rollbackProjectDir, "app.ts"), "utf8"), "export const version = 99;\n");
    assert.equal(threads.getThread(tid)?.turns.length, 1);
    assert.equal(cpSvc.list(tid).checkpoints[0]?.stale, undefined);
  } finally {
    await host.stop();
  }
});
