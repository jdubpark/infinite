import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { workerCall } from "../packages/host/src/ipc.js";
import { runnerDirectory } from "../packages/host/src/sprites/launch-guest.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import {
  encodeLine, helloSchema, hostFrameSchema, JsonLines, pingSchema,
  type Hello, type HookRequest, type HookResponseFrame, type OutEvent, type RunnerFrame, type Welcome,
} from "../packages/host/src/sprites/link-protocol.js";
import { spritePlan } from "../packages/host/src/sprites/member-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { RunnerStore, type RunnerActions } from "../packages/host/src/sprites/runner-store.js";
import type { TeamAssignment, TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { Config, Event, Receipt, WorkerRequest, WorkerState } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { openRecoveryHost, recoveryManager } from "./fixtures/sprite-recovery-host.js";
import { processes, waitFor, WORKER_ENTRY } from "./helpers.js";
import { base, fixture, token } from "./sprite-launch-fake.js";

function runner(directory: string) {
  const store = new RunnerStore(directory);
  const started = store.append({ k: "started", pid: 42, cols: 80, rows: 30 });
  assert.ok(started.k === "started");
  const connections = new Set<WebSocket>();
  const hellos: Hello["hello"][] = [];
  const waiting = new Map<WebSocket, Hello["hello"]>();
  const pending = new Map<string, HookRequest>();
  const replies: HookResponseFrame[] = [];
  const signals: string[] = [], inputs: string[] = [];
  const drop = { ack: false, input: false, enter: false };
  let active: WebSocket | undefined;
  let held = false;

  function send(socket: WebSocket, frame: RunnerFrame | Welcome) {
    if (socket.readyState === WebSocket.OPEN) socket.send(Buffer.concat([Buffer.from([1]), Buffer.from(encodeLine(frame))]));
  }
  function welcome(socket: WebSocket, hello: Hello["hello"]) {
    assert.ok(store.acceptEpoch(hello.epoch, hello.instance));
    assert.ok(hello.outFrom <= store.lastOut);
    active = socket;
    send(socket, { hello: { v: 2, lastApplied: store.lastApplied, pending: [...pending.values()] } });
    for (const record of store.after(hello.outFrom)) send(socket, record);
  }
  function publish(event: OutEvent) {
    const record = store.append(event);
    if (active) send(active, record);
    return record.n;
  }
  const actions: RunnerActions = {
    async start() { throw new Error("Unexpected provider launch"); },
    apply(frame) {
      if (frame.k === "hr" && pending.delete(frame.id)) replies.push(frame);
    },
  };

  return {
    started, connections, hellos, pending, replies, signals, publish, inputs, drop,
    applied: () => store.lastApplied,
    attach(socket: WebSocket) {
      connections.add(socket);
      const lines = new JsonLines();
      let hello: Hello["hello"] | undefined;
      socket.on("close", () => {
        connections.delete(socket);
        waiting.delete(socket);
        if (active === socket) active = undefined;
      });
      socket.on("message", (bytes, binary) => {
        assert.ok(binary && Buffer.isBuffer(bytes));
        if (bytes[0] === 4) { socket.close(); return; }
        assert.equal(bytes[0], 0);
        for (const value of lines.push(bytes.subarray(1))) {
          if (!hello) {
            hello = helloSchema.parse(value).hello;
            hellos.push(hello);
            if (held) waiting.set(socket, hello);
            else welcome(socket, hello);
          } else {
            const ping = pingSchema.safeParse(value);
            if (ping.success) send(socket, { q: ping.data.p });
            else {
              const frame = hostFrameSchema.parse(value);
              assert.equal(socket, active);
              assert.notEqual(frame.k, "relaunch");
              if (frame.k === "s" && signals.push(frame.signal) === 1) continue;
              if (frame.k === "i") {
                inputs.push(Buffer.from(frame.d, "base64").toString("utf8"));
                if (drop.input || drop.enter && inputs.at(-1) === "\r") continue;
              }
              void store.accept([frame], actions, record => send(socket, record)).then(ack => {
                if (!drop.ack) send(socket, { ack });
              });
            }
          }
        }
      });
    },
    hold() { held = true; },
    release() {
      held = false;
      for (const [socket, hello] of waiting) welcome(socket, hello);
      waiting.clear();
    },
    close() {
      for (const socket of connections) socket.terminate();
      store.close();
    },
  };
}

function terminalOutput(events: Event[]) {
  return events.filter(event => event.type === "output").map(event => event.data.text).join("");
}

test("a killed Sprite worker resumes one recording across concurrent detection and an API restart", { timeout: 105_000 }, async t => {
  const f = await fixture(t);
  const peer = runner(f.dir);
  f.state.workerExec = peer.attach;
  let releaseToken!: () => void;
  const tokenGate = new Promise<void>(resolve => { releaseToken = resolve; });
  const tokenRequests = () => f.calls.filter(call => call.url === "/v1/tokens/attenuate").length;
  let api: Awaited<ReturnType<typeof openRecoveryHost>> | undefined;
  const sessionId = randomUUID();
  const stateDir = join(f.dir, "state");
  const sessionDir = join(stateDir, "sessions", sessionId);
  const statusFile = join(sessionDir, "status.sealed");
  const saved = () => unseal<WorkerState>(f.key, sessionId + ":status", readFileSync(statusFile, "utf8"));
  try {
    const project = join(f.dir, "project"), workspaceDir = join(f.dir, "teams-workspaces");
    const team = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "implementer", taskId: "work" } as const satisfies TeamAssignment;
    const owner = { kind: "team-member", runId: team.runId, memberId: team.memberId } as const;
    const workspace = join(workspaceDir, team.runId, "integration"), cwd = join(workspace, "..", "members", team.memberId);
    for (const dir of [project, workspace, cwd]) mkdirSync(dir, { mode: 0o700, recursive: true });
    const config: Config = {
      stateDir, runDir: join(f.dir, "run"), keyFile: join(f.dir, "key"), agents: { claude: { command: "claude", args: [] } },
      port: 0, origin: f.apiUrl, tokens: [], environment: "cloud", enableDemo: false, maxSessions: 1,
      projects: [{ id: "fixture", name: "Fixture", path: project }], teams: { workspaceDir }, sprites: { ...f.config, apiUrl: f.apiUrl },
    };
    const { manager, sprites } = recoveryManager(config, f.key, token);
    const { name } = sprites.ledger.begin(owner);
    await f.api.createSprite({ name, labels: [sprites.ownerLabel] });
    sprites.ledger.markLive(name);
    sprites.operations.store.save({ phase: "started", owner, name, record: peer.started });
    const sprite = { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH, dir: runnerDirectory(team.memberId) };
    const at = new Date().toISOString();
    const member: TeamMember = {
      ...team, provider: "claude", sessionId, title: "Implement", prompt: "Implement the fixture change", cwd, baseCommit: base,
      sprite: { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH }, status: "running", cursor: 0, startedAt: at, stopRequestId: randomUUID(),
    };
    const run: TeamRun = {
      id: team.runId, projectId: "fixture", provider: "claude", title: "Resume a Sprite member", objective: "Finish the fixture change",
      status: "implementing", revision: 1, parallelism: 1, parallelismCeiling: 1, createdAt: at, updatedAt: at, branch: "main",
      workspace, baseCommit: base, members: [member], tasks: [{ id: "work", title: "Work", instructions: member.prompt,
        paths: ["fixture.txt"], dependsOn: [], memberId: team.memberId, revision: 1, status: "running" }],
      checks: [], decisions: [], events: [], steering: [], round: 0,
    };
    const stored: Stored = { run, prepared: true, fingerprint: "fixture", receipts: {} };
    writeSealed(join(config.stateDir, "teams", run.id + ".sealed"), f.key, "team:" + run.id, stored);
    const plan = spritePlan(config, run, member, team, manager.projectContexts.snapshot(run.projectId), {});
    assert.ok(plan);
    const original = await manager.withSpriteSlot(sessionId, () => manager.createTeamSession({
      requestId: sessionId, provider: "claude", projectId: run.projectId, title: member.title, prompt: member.prompt,
    }, team, cwd, undefined, workspaceDir, false, { sprite, spritePlan: plan }), owner);
    await waitFor(async () => peer.hellos.length, count => count === 1, 20_000);
    await waitFor(() => manager.state(sessionId), state => state.status === "running");

    const events = (after = 0) => {
      const page = manager.events(sessionId, after, 200);
      assert.equal(page.more, false);
      return page.events;
    };
    const output = (bytes: Buffer | string) => peer.publish({ k: "o", d: (typeof bytes === "string" ? Buffer.from(bytes) : bytes).toString("base64") });
    const send = (request: WorkerRequest) => workerCall<Receipt & { result?: string }>(manager.socketTarget, sessionId, request);
    const question = "Press y to proceed or n to cancel [Y/n]";
    output(question);
    const asking = await waitFor(() => manager.state(sessionId), state => state.attention.prompt?.kind === "yes-no", 20_000);
    const answer = { op: "answer", requestId: randomUUID(), promptId: asking.attention.prompt!.id, option: 1 } as const;
    const answered = await send(answer);
    assert.equal(answered.state, "delivered");
    assert.equal(answered.result, "still-open");
    assert.equal("digest" in answered, false);
    assert.deepEqual(peer.inputs, ["n", "\r"]);
    const ready = "\x1b[2J\x1b[Hbefore worker death\r\n";
    const checkpoint = output(ready);
    await waitFor(async () => saved().spriteOutSeq, cursor => cursor === checkpoint);
    const character = Buffer.from("漢");
    output(Buffer.concat([Buffer.from("split prefix "), character.subarray(0, 1)]));
    await waitFor(async () => events(), recorded => terminalOutput(recorded).endsWith("split prefix "));
    peer.drop.ack = true;
    const applied = { op: "raw", requestId: randomUUID(), text: "received before death" } as const;
    assert.equal((await send(applied)).state, "uncertain");
    const lastApplied = peer.applied();
    peer.drop.input = true;
    const dropped = { op: "raw", requestId: randomUUID(), text: "dropped before death" } as const;
    assert.equal((await send(dropped)).state, "uncertain");
    assert.equal(peer.applied(), lastApplied);
    const numbers = events().filter(event => event.type === "input-result" && event.data.spriteFrame !== undefined);
    assert.ok(numbers.some(event => event.data.requestId === applied.requestId && event.data.spriteFrame === lastApplied));
    assert.ok(numbers.some(event => event.data.requestId === dropped.requestId && event.data.spriteFrame === lastApplied + 1));
    const stop = () => manager.stopTeamSession(sessionId, member.stopRequestId, team);
    await stop();
    await waitFor(async () => peer.signals.length, count => count === 1);
    const before = events();
    const first = saved();
    assert.equal(first.spriteOutSeq, checkpoint);
    assert.ok(first.workerPid);
    assert.equal(first.spritePid, peer.started.pid);
    assert.equal(first.pid, undefined);

    peer.hold();
    process.kill(first.workerPid, "SIGKILL");
    await waitFor(async () => peer.connections.size, count => count === 0);
    output(Buffer.concat([character.subarray(1), Buffer.from(" after worker death\r\n")]));
    await assert.rejects(manager.withSpriteSlot(randomUUID(), async () => {}), /configured session limit/);

    f.state.workerToken = randomUUID();
    f.state.beforeWorkerToken = () => tokenGate;
    api = await openRecoveryHost(config, f.key, token, true);
    await waitFor(async () => tokenRequests(), count => count === 2);
    await api.detect(sessionId);
    releaseToken();
    const resumedHello = await waitFor(async () => peer.hellos[1], hello => hello !== undefined, 20_000);
    assert.ok(resumedHello);
    assert.equal(resumedHello.epoch, peer.hellos[0].epoch + 1);
    assert.equal(resumedHello.outFrom, checkpoint);
    assert.notEqual(resumedHello.instance, peer.hellos[0].instance);
    const resumedPid = saved().workerPid;
    assert.ok(resumedPid && resumedPid !== first.workerPid);

    await api.stop();
    const restarted = api = await openRecoveryHost(config, f.key, token, true);
    const report = { requestId: randomUUID(), runId: team.runId, memberId: team.memberId, revision: team.revision,
      report: { kind: "result", summary: "The fixture change is complete." } };
    const hookId = randomUUID();
    peer.pending.set(hookId, { k: "h", id: hookId, path: "/hook/team-report", body: JSON.stringify(report) });
    peer.drop.ack = peer.drop.input = false;
    peer.release();
    const reply = await waitFor(async () => peer.replies[0], value => value !== undefined);
    assert.deepEqual(reply, { k: "hr", n: lastApplied + 1, id: hookId, status: 204, type: "", body: "" });
    const live = "live output after reconnect\r\n";
    const liveCursor = output(live);
    await waitFor(async () => saved().spriteOutSeq, cursor => cursor === liveCursor);
    const attached = await waitFor(() => restarted.state(sessionId), state => state.screen.includes("live output after reconnect"));
    assert.equal(attached.status, "running");
    assert.equal(attached.outputTailIncomplete, undefined);
    assert.deepEqual(attached.runtime, original.runtime);
    assert.equal(attached.spritePid, peer.started.pid);
    assert.equal(saved().workerPid, resumedPid);
    assert.match(attached.screen, /before worker death/);
    assert.match(attached.screen, /split prefix 漢 after worker death/);
    assert.equal(peer.hellos.length, 2);
    assert.equal(f.calls.filter(call => call.method === "WS").length, 2);
    assert.equal(tokenRequests(), 2);

    assert.deepEqual(await send(answer), answered);
    await assert.rejects(send({ ...answer, option: 0 }), /different input/);
    assert.equal((await send(applied)).state, "delivered");
    assert.equal((await send(dropped)).state, "uncertain");
    assert.deepEqual(peer.inputs, ["n", "\r", applied.text, dropped.text]);
    await stop();
    await stop();
    await waitFor(async () => peer.signals.length, count => count === 2);
    assert.deepEqual(peer.signals, ["SIGTERM", "SIGTERM"]);
    output(question);
    const next = await waitFor(() => manager.state(sessionId), state => state.attention.prompt?.kind === "yes-no" &&
      state.attention.prompt.id !== answer.promptId, 20_000);
    const lostAnswer = { ...answer, requestId: randomUUID(), promptId: next.attention.prompt!.id };
    peer.drop.enter = true;
    const closing = "\x1b[2J\x1b[Hclosed elsewhere";
    const unconfirmed = send(lostAnswer);
    await waitFor(async () => peer.inputs.length, count => count === 6);
    output(closing);
    const observed = await unconfirmed;
    assert.equal(observed.state, "uncertain");
    assert.equal(observed.result, "closed");
    assert.equal(events().some(event => event.type === "signal" && event.data.promptId === lostAnswer.promptId &&
      (event.data.kind === "answer" || event.data.reason === "answered-here")), false);
    const finished = peer.publish({ k: "x", code: 0, signal: null, lost: false, tailComplete: true, drain: "skipped" });
    const exited = await waitFor(async () => saved(), state => state.status === "exited" && state.spriteOutSeq === finished);
    assert.equal(exited.exitCode, 0);
    assert.equal(exited.outputTailIncomplete, undefined);
    assert.equal(await manager.withSpriteSlot(randomUUID(), async () => "admitted"), "admitted");

    const final = events(), resumed = events(before.at(-1)!.seq);
    assert.deepEqual(final.slice(0, before.length), before);
    assert.deepEqual(final.map(event => event.seq), final.map((_, index) => index + 1));
    assert.deepEqual(resumed, final.slice(before.length));
    assert.equal(resumed.filter(event => event.type === "input-intent" && event.data.op === "stop").length, 1);
    assert.ok(resumed.some(event => event.type === "lifecycle" && event.data.requestId === dropped.requestId));
    assert.equal(final.some(event => event.type === "input-result" && event.data.requestId === dropped.requestId &&
      event.data.state === "delivered"), false);
    assert.equal(terminalOutput(final), question + ready + "split prefix 漢 after worker death\r\n" + live + question + closing);
    assert.deepEqual(resumed.filter(event => event.type === "team-report").map(event => event.data), [report]);
    const gaps = resumed.filter(event => event.type === "lifecycle" && event.data.spriteLink);
    assert.equal(gaps.length, 1);
    const gap = gaps[0].data.spriteLink as { from: number; to: number; lost: boolean };
    assert.equal(gap.lost, false);
    assert.ok(gap.from >= Date.parse(before.at(-1)!.at));
    assert.ok(gap.to >= gap.from);
    assert.match(String(gaps[0].data.text), /^Sprite link disconnected from /);
    await waitFor(async () => peer.connections.size, count => count === 0);
  } finally {
    releaseToken();
    try { await api?.stop(); } finally {
      try {
        if (existsSync(statusFile)) {
          const pid = saved().workerPid;
          if (pid && processes().some(row => row.pid === pid && row.command.includes(WORKER_ENTRY))) try { process.kill(pid, "SIGKILL"); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
      } finally { peer.close(); }
    }
  }
});
