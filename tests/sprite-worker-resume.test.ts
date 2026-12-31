import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { terminalConnection } from "../packages/host/src/client-transport.js";
import { hashToken } from "../packages/host/src/config.js";
import { connectTerminals } from "../packages/host/src/terminal-stream.js";
import { workerCall, type WorkerError } from "../packages/host/src/ipc.js";
import { runnerDirectory } from "../packages/host/src/sprites/launch-guest.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import {
  encodeLine, helloSchema, hostFrameSchema, JsonLines, pingSchema,
  type Hello, type HookRequest, type HookResponseFrame, type HostFrame, type OutEvent, type RunnerFrame, type Welcome,
} from "../packages/host/src/sprites/link-protocol.js";
import { spritePlan } from "../packages/host/src/sprites/member-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { RunnerStore, type RunnerActions } from "../packages/host/src/sprites/runner-store.js";
import type { TeamAssignment, TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { Config, ControlLease, Event, Receipt, WorkerRequest, WorkerState } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { openRecoveryHost, recoveryManager } from "./fixtures/sprite-recovery-host.js";
import { processes, waitFor, WORKER_ENTRY } from "./helpers.js";
import { base, fixture, token, account } from "./sprite-launch-fake.js";

let gateFile = "";
const { spawn } = childProcess;
childProcess.spawn = ((command: string, args: string[], options: childProcess.SpawnOptions) => {
  if (!gateFile || !args.at(-1)?.includes(WORKER_ENTRY)) return spawn(command, args, options);
  const gate = pathToFileURL(resolve("tests/fixtures/exec-stream-gate.mjs"));
  gate.searchParams.set("file", gateFile);
  return spawn(command, [...args.slice(0, -1), "--import", gate.href, args.at(-1)!], options);
}) as typeof childProcess.spawn;
syncBuiltinESMExports();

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
  const drop = { ack: false, input: false, enter: false, tail: false, lastOut: false, signal: false };
  const latency = { ms: 0, pending: 0, peak: 0 };
  let releaseTail: (() => void) | undefined;
  let active: WebSocket | undefined;
  let held = false;
  let beat: NodeJS.Timeout | undefined;

  function send(socket: WebSocket, frame: RunnerFrame | Welcome) {
    if (socket.readyState === WebSocket.OPEN) socket.send(Buffer.concat([Buffer.from([1]), Buffer.from(encodeLine(frame))]));
  }
  function accept(socket: WebSocket, frames: HostFrame[]) {
    void store.accept(frames, actions, record => send(socket, record)).then(ack => {
      if (drop.ack) return;
      if (!latency.ms) return send(socket, { ack });
      latency.peak = Math.max(latency.peak, ++latency.pending);
      setTimeout(() => { latency.pending--; send(socket, { ack }); }, latency.ms);
    });
  }
  function welcome(socket: WebSocket, hello: Hello["hello"]) {
    assert.ok(store.acceptEpoch(hello.epoch, hello.instance));
    assert.ok(hello.outFrom <= store.lastOut);
    active = socket;
    send(socket, { hello: {
      v: 2, lastApplied: store.lastApplied, pending: [...pending.values()], ...(drop.lastOut ? {} : { lastOut: store.lastOut }),
    } });
    for (const record of store.after(hello.outFrom)) {
      if (drop.tail && record.n === store.lastOut) releaseTail = () => send(socket, record);
      else send(socket, record);
    }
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
    started, connections, hellos, pending, replies, signals, publish, inputs, drop, latency,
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
              if (frame.k === "s") {
                signals.push(frame.signal);
                if (drop.signal) continue;
              }
              if (frame.k === "i") {
                inputs.push(Buffer.from(frame.d, "base64").toString("utf8"));
                if (drop.input || drop.enter && inputs.at(-1) === "\r") continue;
              }
              accept(socket, [frame]);
            }
          }
        }
      });
    },
    releaseTail() {
      assert.ok(releaseTail);
      releaseTail();
      releaseTail = undefined;
      drop.tail = false;
    },
    hook(path: string, body: object, expected = false) {
      assert.ok(active);
      const frame = { k: "h" as const, id: randomUUID(), path, body: JSON.stringify(body) };
      if (expected) pending.set(frame.id, frame);
      send(active, frame);
    },
    pause() {
      for (const socket of connections) socket.pause();
      clearInterval(beat);
      beat = setInterval(() => { if (active) send(active, { q: Date.now() }); }, 1000);
    },
    resume() {
      clearInterval(beat);
      for (const socket of connections) socket.resume();
    },
    hold() { held = true; },
    release() {
      held = false;
      for (const [socket, hello] of waiting) welcome(socket, hello);
      waiting.clear();
    },
    close() {
      clearInterval(beat);
      for (const socket of connections) socket.terminate();
      store.close();
    },
  };
}

function journaledAnswers({ manager, sessionId }: Member) {
  const page = manager.events(sessionId, 0, 200, new Set(["input-intent"]));
  assert.equal(page.more, false);
  return page.events.filter(event => event.data.op === "answer").map(event => event.data.requestId);
}

function terminalOutput(events: Event[]) {
  return events.filter(event => event.type === "output").map(event => event.data.text).join("");
}

async function startMember(f: Awaited<ReturnType<typeof fixture>>, peer: ReturnType<typeof runner>, sessionId: string) {
  const stateDir = join(f.dir, "state");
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
  const source = sprites.ledger.begin({ kind: "golden", key: "fixture" }).name;
  sprites.ledger.activateGolden(source, { commit: base, user: account, checkpoint: "golden-fixture",
    identity: { projectId: "fixture", runtimeDigest: "a".repeat(64), setupHash: "b".repeat(64), recipeVersion: 5 } });
  const { name } = sprites.ledger.begin(owner);
  sprites.ledger.bindSource(name, source);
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
  return { manager, team, member, config, original, events, output, send };
}

type Member = Awaited<ReturnType<typeof startMember>> & {
  peer: ReturnType<typeof runner>;
  f: Awaited<ReturnType<typeof fixture>>;
  sessionId: string;
  saved(): WorkerState;
  openApi(): ReturnType<typeof openRecoveryHost>;
};

async function withMember(t: TestContext, exercise: (member: Member) => Promise<void>) {
  const f = await fixture(t);
  const peer = runner(f.dir);
  f.state.workerExec = peer.attach;
  gateFile = join(f.dir, "stream-gate");
  let api: Awaited<ReturnType<typeof openRecoveryHost>> | undefined;
  const sessionId = randomUUID();
  const stateDir = join(f.dir, "state");
  const sessionDir = join(stateDir, "sessions", sessionId);
  const statusFile = join(sessionDir, "status.sealed");
  const saved = () => unseal<WorkerState>(f.key, sessionId + ":status", readFileSync(statusFile, "utf8"));
  try {
    const member = await startMember(f, peer, sessionId);
    const openApi = async () => api = await openRecoveryHost(member.config, f.key, token, true);
    await exercise({ ...member, saved, f, peer, sessionId, openApi });
  } finally {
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
}

test("a killed Sprite worker resumes one recording across concurrent detection and an API restart", { timeout: 105_000 }, t => withMember(t, async env => {
  const { manager, team, member, original, events, output, send, peer, f, sessionId, saved, openApi } = env;
  let releaseToken!: () => void;
  const tokenGate = new Promise<void>(resolve => { releaseToken = resolve; });
  const tokenRequests = () => f.calls.filter(call => call.url === "/v1/tokens/attenuate").length;
  try {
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
    await waitFor(async () => peer.inputs.length, count => count === 3);
    const lastApplied = peer.applied();
    peer.drop.input = true;
    const dropped = { op: "raw", requestId: randomUUID(), text: "dropped before death" } as const;
    assert.equal((await send(dropped)).state, "uncertain");
    await waitFor(async () => peer.inputs.length, count => count === 4);
    assert.equal(peer.applied(), lastApplied);
    const numbers = events().filter(event => event.type === "input-result" && event.data.spriteFrame !== undefined);
    assert.ok(numbers.some(event => event.data.requestId === applied.requestId && event.data.spriteFrame === lastApplied));
    assert.ok(numbers.some(event => event.data.requestId === dropped.requestId && event.data.spriteFrame === lastApplied + 1));
    peer.drop.signal = true;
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
    const api = await openApi();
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
    const restarted = await openApi();
    const report = { requestId: randomUUID(), runId: team.runId, memberId: team.memberId, revision: team.revision,
      report: { kind: "result", summary: "The fixture change is complete." } };
    const hookId = randomUUID();
    peer.pending.set(hookId, { k: "h", id: hookId, path: "/hook/team-report", body: JSON.stringify(report) });
    peer.drop.ack = peer.drop.input = peer.drop.signal = false;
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
    await assert.rejects(send({ ...answer, option: 0 }), { code: "unsupported", message: "Request ID already belongs to different input" });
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
  } finally { releaseToken(); }
}));

test("a replacement refuses a fresh answer to A while the runner withholds prompt B", { timeout: 75_000 }, t => withMember(t, async env => {
  const { output, manager, sessionId, send, saved, peer, openApi } = env;
  const first = "Prompt A. Press y to proceed or n to cancel [Y/n]";
  const second = "Prompt B. Press y to proceed or n to cancel [Y/n]";
  output(first);
  const asking = await waitFor(() => manager.state(sessionId), state => state.attention.prompt?.kind === "yes-no", 20_000);
  const answer = { op: "answer", requestId: randomUUID(), promptId: asking.attention.prompt!.id, option: 1 } as const;
  const receipt = await send(answer);
  assert.equal(receipt.state, "delivered");
  assert.deepEqual(peer.inputs, ["n", "\r"]);
  const before = saved();
  assert.equal(before.attention.prompt?.id, answer.promptId);
  assert.ok(before.workerPid);
  process.kill(before.workerPid, "SIGKILL");
  await waitFor(async () => peer.connections.size, count => count === 0);
  const intermediate = output("\x1b[0m");
  const last = output("\x1b[2J\x1b[H" + second);
  peer.drop.tail = true;
  const api = await openApi();
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === intermediate, 25_000);
  const stale = await api.state(sessionId);
  assert.equal(stale.status, "running");
  assert.equal(stale.attention.prompt?.id, answer.promptId);
  assert.ok(stale.screen.includes(first));
  const fresh = () => send({ ...answer, requestId: randomUUID(), option: 0 });
  await assert.rejects(fresh(), { code: "prompt-changed" });
  await assert.rejects(send({ op: "raw", text: "y", requestId: randomUUID() }), { code: "unsupported" });
  await assert.rejects(send({ op: "key", key: "enter", requestId: randomUUID() }), { code: "unsupported" });
  await assert.rejects(send({ op: "input", text: "yes", submit: true, force: true, requestId: randomUUID() }), { code: "unsupported" });
  peer.releaseTail();
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === last);
  assert.ok((await api.state(sessionId)).screen.includes(second));
  await assert.rejects(fresh(), { code: "prompt-changed" });
  assert.deepEqual(await send(answer), receipt);
  assert.deepEqual(peer.inputs, ["n", "\r"]);
  const next = await waitFor(() => api.state(sessionId), state => state.attention.prompt?.title === second);
  const current = { ...answer, requestId: randomUUID(), promptId: next.attention.prompt!.id };
  peer.hold();
  for (const socket of peer.connections) socket.terminate();
  await waitFor(() => api.state(sessionId), state => state.status === "unavailable");
  await assert.rejects(send(current), { code: "prompt-changed" });
  peer.drop.lastOut = true;
  peer.release();
  await waitFor(() => api.state(sessionId), state => state.status === "running");
  const legacy = output("\x1b[0m");
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === legacy);
  await assert.rejects(send({ ...current, requestId: randomUUID() }), { code: "prompt-changed" });
  assert.deepEqual(peer.inputs, ["n", "\r"]);
  assert.deepEqual(journaledAnswers(env), [answer.requestId], "a refused answer was journaled");
}));

test("the terminal streams 100 keys before 100 round trips on a 100 ms Sprite link", { timeout: 45_000 }, t => withMember(t, async env => {
  const { peer, sessionId, config, f, saved } = env;
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === peer.started.n);
  const server = createServer();
  const origin = new URL(config.origin);
  await new Promise<void>(resolve => server.listen(0, origin.hostname, resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin.port = String(address.port);
  const { manager } = recoveryManager({ ...config, origin: origin.origin, port: address.port }, f.key, token);
  const credential = randomUUID();
  const device = { id: randomUUID(), label: "Owner", role: "owner" as const, hash: hashToken(credential) };
  const close = connectTerminals(server, manager, value => value === credential ? device : undefined);
  const terminal = terminalConnection({ kind: "direct", origin: origin.origin, token: credential }, sessionId, 0, new AbortController().signal, { control: true });
  try {
    const pages = terminal.pages();
    assert.ok((await pages.next()).value?.open);
    assert.ok(await terminal.control("claim"));
    peer.latency.ms = 100;
    const keys = Array.from({ length: 100 }, (_, i) => String(i % 10));
    const start = Date.now();
    for (const key of keys) await terminal.raw(key);
    await waitFor(async () => peer.inputs.length, count => count === keys.length);
    const elapsed = Date.now() - start;
    t.diagnostic("100 keys reached the runner in " + elapsed + " ms");
    assert.ok(elapsed < 9000);
    assert.ok(peer.latency.peak > 1);
    assert.deepEqual(peer.inputs, keys);
    await waitFor(async () => peer.latency.pending, pending => pending === 0);
    await terminal.control("release");
  } finally {
    terminal.close();
    close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}));

test("pending confirmations do not serialize writes and empty input is delivered without a frame", { timeout: 45_000 }, t => withMember(t, async env => {
  const { peer, saved, send } = env;
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === peer.started.n);
  const empty = { op: "raw", text: "", requestId: randomUUID() } as const;
  const local = await send(empty);
  assert.equal(local.state, "delivered");
  assert.deepEqual(await send(empty), local);
  assert.equal(peer.inputs.length, 0);
  peer.drop.ack = true;
  const submit = { op: "input", requestId: randomUUID(), text: "message", submit: true } as const;
  const pending = send(submit);
  await waitFor(async () => peer.inputs.length, count => count === 2);
  const key = { op: "key", key: "tab", requestId: randomUUID() } as const;
  const first = await Promise.race([pending, send(key)]);
  assert.equal(first.requestId, key.requestId);
  assert.equal(first.accepted, true);
  assert.equal(first.state, "uncertain");
  assert.equal((await pending).state, "uncertain");
  peer.drop.ack = false;
  await send({ op: "raw", requestId: randomUUID(), text: "x" });
  await waitFor(() => send(key), receipt => receipt.state === "delivered");
  assert.equal((await send(submit)).state, "delivered");
  assert.deepEqual(peer.inputs, ["message", "\r", "\t", "x"]);
}));

test("a stop returns during an outage and stale keys cannot follow it onto a different screen", { timeout: 45_000 }, t => withMember(t, async env => {
  const { manager, peer, sessionId, saved, output, send } = env;
  const seen = output("original screen");
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === seen);
  peer.hold();
  for (const socket of peer.connections) socket.terminate();
  await waitFor(() => manager.state(sessionId), state => state.status === "unavailable");
  const allowed = { op: "key", key: "tab", requestId: randomUUID() } as const;
  const queued = await send(allowed);
  assert.equal(queued.accepted, true);
  assert.equal(queued.state, "uncertain");
  peer.release();
  await waitFor(() => send(allowed), receipt => receipt.state === "delivered");
  assert.deepEqual(peer.inputs, ["\t"]);
  peer.hold();
  for (const socket of peer.connections) socket.terminate();
  await waitFor(() => manager.state(sessionId), state => state.status === "unavailable");
  const unseen = output("\x1b[2J\x1b[Hanother screen");
  const keys = Array.from({ length: 12 }, () => ({ op: "key", key: "enter", requestId: randomUUID() } as const));
  const submit = { op: "input", requestId: randomUUID(), text: "offline", submit: true } as const;
  const stop = { op: "stop", requestId: randomUUID() } as const;
  const start = Date.now();
  const pending = [...keys, submit].map(send);
  const responses = await Promise.all([...pending, send(stop)]);
  assert.ok(Date.now() - start < 3000);
  for (const receipt of responses) {
    assert.equal(receipt.accepted, true);
    assert.equal(receipt.state, "uncertain");
  }
  peer.release();
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === unseen);
  await waitFor(async () => peer.signals.length, count => count === 1);
  assert.equal(peer.signals[0], "SIGTERM");
  await waitFor(() => send(stop), receipt => receipt.state === "delivered");
  assert.deepEqual(peer.inputs, ["\t"]);
  assert.equal((await send(keys[0])).state, "uncertain");
  assert.equal((await send(submit)).state, "uncertain");
}));

test("a reconnect does not replay an answer after a hook changes the request it was accepted for", { timeout: 75_000 }, t => withMember(t, async env => {
  const { manager, peer, sessionId, saved, output, send, events } = env;
  const visible = "npm run build --workspace packages/host &&";
  const command = visible + " rm -rf build";
  const shown = output("\x1b[2J\x1b[HBash command\r\n  " + visible + " …\r\n\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n");
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === shown, 20_000);
  const asking = await waitFor(() => manager.state(sessionId), state => Boolean(state.attention.prompt?.hash), 20_000);
  const accepted = asking.attention.prompt!;
  assert.equal(accepted.destructive, undefined);
  peer.drop.enter = true;
  const answer = { op: "answer", requestId: randomUUID(), promptId: accepted.id, revision: accepted.revision, option: 0 } as const;
  const unconfirmed = await send(answer);
  assert.equal(unconfirmed.state, "uncertain");
  assert.equal(unconfirmed.result, "still-open");
  assert.deepEqual(peer.inputs, ["\r"]);

  peer.hook("/hook/claude", { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command } });
  const merged = await waitFor(() => manager.state(sessionId), state => state.attention.prompt?.revision !== accepted.revision);
  const changed = merged.attention.prompt;
  assert.deepEqual([changed?.id, changed?.hash, changed?.destructive], [accepted.id, accepted.hash, { pattern: "rm-recursive-force" }]);

  peer.drop.enter = false;
  peer.hold();
  for (const socket of peer.connections) socket.terminate();
  await waitFor(() => manager.state(sessionId), state => state.status === "unavailable");
  peer.release();
  await waitFor(() => manager.state(sessionId), state => state.status === "running", 20_000);
  const later = { op: "raw", requestId: randomUUID(), text: "x" } as const;
  await waitFor(() => send(later), receipt => receipt.state === "delivered");
  assert.deepEqual(peer.inputs, ["\r", "x"], "the reconnect typed Enter into the changed request");

  const retried = await send(answer);
  assert.equal(retried.state, "uncertain");
  assert.equal(retried.result, "still-open");
  assert.equal(events().some(event => event.data.requestId === answer.requestId &&
    (event.data.state === "delivered" || event.data.kind === "answer")), false);
  const open = (await manager.state(sessionId)).attention.prompt;
  assert.deepEqual([open?.id, open?.revision], [accepted.id, changed?.revision]);
}));

test("a reconnect never replays the Enter of an answer, with a pending hook or an unchanged request, and still replays ordinary input", { timeout: 90_000 }, t => withMember(t, async env => {
  const { manager, peer, sessionId, saved, output, send, events } = env;
  const visible = "npm run build --workspace packages/host &&";
  const command = visible + " rm -rf build";
  const shown = output("\x1b[2J\x1b[HBash command\r\n  " + visible + " …\r\n\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n");
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === shown, 20_000);
  const asking = await waitFor(() => manager.state(sessionId), state => Boolean(state.attention.prompt?.hash), 20_000);
  const accepted = asking.attention.prompt!;
  const lose = async (prompt: typeof accepted) => {
    const answer = { op: "answer", requestId: randomUUID(), promptId: prompt.id, revision: prompt.revision, option: 0 } as const;
    peer.drop.enter = true;
    const unconfirmed = await send(answer);
    assert.deepEqual([unconfirmed.state, unconfirmed.result], ["uncertain", "still-open"]);
    return answer;
  };
  const reconnect = async (duringOutage?: () => void) => {
    peer.drop.enter = false;
    peer.hold();
    for (const socket of peer.connections) socket.terminate();
    await waitFor(() => manager.state(sessionId), state => state.status === "unavailable");
    duringOutage?.();
    peer.release();
    await waitFor(() => manager.state(sessionId), state => state.status === "running", 20_000);
  };

  const first = await lose(accepted);
  assert.deepEqual(peer.inputs, ["\r"]);
  const hook = randomUUID();
  await reconnect(() => peer.pending.set(hook, {
    k: "h", id: hook, path: "/hook/claude",
    body: JSON.stringify({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command } }),
  }));
  const merged = await waitFor(() => manager.state(sessionId), state => state.attention.prompt?.revision !== accepted.revision);
  const changed = merged.attention.prompt!;
  assert.deepEqual([changed.id, changed.destructive], [accepted.id, { pattern: "rm-recursive-force" }]);
  await waitFor(async () => peer.replies.map(reply => reply.id), ids => ids.includes(hook));
  assert.deepEqual(peer.inputs, ["\r"], "the reconnect replayed Enter before the worker merged the pending hook");
  const retried = await send(first);
  assert.deepEqual([retried.state, retried.result], ["uncertain", "still-open"]);
  assert.equal(events().some(event => event.data.requestId === first.requestId &&
    (event.data.state === "delivered" || event.data.kind === "answer")), false);

  const second = await lose(changed);
  assert.deepEqual(peer.inputs, ["\r", "\r"]);
  peer.drop.input = true;
  const key = { op: "key", key: "tab", requestId: randomUUID() } as const;
  assert.equal((await send(key)).state, "uncertain");
  await waitFor(async () => peer.inputs.length, count => count === 3);
  peer.drop.input = false;
  await reconnect();
  await waitFor(() => send(key), receipt => receipt.state === "delivered");
  assert.deepEqual(peer.inputs, ["\r", "\r", "\t", "\t"], "the reconnect replayed the Enter of an answer to an unchanged request");
  const kept = await send(second);
  assert.deepEqual([kept.state, kept.result], ["uncertain", "still-open"]);
  assert.equal(events().some(event => event.data.requestId === second.requestId &&
    (event.data.state === "delivered" || event.data.kind === "answer")), false);
  const open = (await manager.state(sessionId)).attention.prompt;
  assert.deepEqual([open?.id, open?.revision], [changed.id, changed.revision]);
}));

test("a retry of a recorded answer returns its receipt while the Sprite stream waits for a drain, and a new answer is refused", { timeout: 90_000 }, t => withMember(t, async env => {
  const { manager, peer, sessionId, output, send } = env;
  output("Press y to proceed or n to cancel [Y/n]");
  const asking = await waitFor(() => manager.state(sessionId), state => state.attention.prompt?.kind === "yes-no", 20_000);
  const answer = { op: "answer", requestId: randomUUID(), promptId: asking.attention.prompt!.id, option: 1 } as const;
  const recorded = await send(answer);
  assert.equal(recorded.state, "delivered");
  const fresh = () => send({ ...answer, requestId: randomUUID(), option: 7 })
    .then(() => "accepted", error => String((error as { code?: string }).code));
  assert.equal(await fresh(), "invalid-option");

  peer.pause();
  const text = "漢".repeat(2730) + "é";
  assert.equal(Buffer.byteLength(text), 8192);
  let busy = false;
  for (let round = 0; !busy && round < 64; round++) {
    await Promise.all(Array.from({ length: 96 }, () => send({ op: "raw", requestId: randomUUID(), text })));
    const retried = await send(answer).catch(error => (error as { code?: string }).code);
    assert.deepEqual(retried, recorded, "a retry with a recorded request id was refused while the stream waited for a drain");
    busy = await fresh() === "prompt-changed";
  }
  assert.ok(busy, "the Sprite stream never waited for a drain");
  assert.equal(peer.hellos.length, 1, "the link reconnected, so the refusal does not show a stream that waited for a drain");
  assert.deepEqual(await send(answer), recorded);
  peer.resume();
  await waitFor(fresh, code => code === "invalid-option", 30_000);
  assert.equal(peer.hellos.length, 1, "the link reconnected while the stream drained");
  const answers: unknown[] = [];
  for (let after = 0, more = true; more; ) {
    const page = manager.events(sessionId, after, 200);
    answers.push(...page.events.filter(event => event.type === "input-intent" && event.data.op === "answer").map(event => event.data.requestId));
    more = page.more;
    after = page.events.at(-1)?.seq ?? after;
  }
  assert.deepEqual(answers, [answer.requestId], "a refused answer was journaled");
}));

test("feedback text and its Enter reach the Sprite runner in one frame, however long the text", { timeout: 60_000 }, t => withMember(t, async env => {
  const { manager, peer, sessionId, saved, output, send } = env;
  const shown = output("\x1b[?2004h\x1b[2J\x1b[HBash command\r\n  rm -rf build\r\n\r\nDo you want to proceed?\r\n" +
    "  1. Yes\r\n  2. Yes, and don't ask again for rm commands\r\n❯ 3. No, and tell Claude what to do differently\r\n");
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === shown, 20_000);
  const asking = await waitFor(() => manager.state(sessionId), state => Boolean(state.attention.prompt?.hash), 20_000);
  const prompt = asking.attention.prompt!;
  assert.equal(prompt.acceptsText, true);
  const text = "漢".repeat(32_000);
  const feedback = { op: "answer", requestId: randomUUID(), promptId: prompt.id, revision: prompt.revision, text } as const;
  const pending = send(feedback).catch(error => ({ state: "refused", result: (error as { code?: string }).code }));
  await waitFor(async () => peer.inputs.length, count => count === 1);
  output("\x1b[2J\x1b[HTell Claude what to do differently:\r\n> ");
  const receipt = await pending;
  await waitFor(async () => peer.inputs.length, count => count >= 2);
  const paste = "\x1b[200~" + text + "\x1b[201~";
  assert.deepEqual(peer.inputs.map(input => input.length), [1, paste.length + 1],
    "the feedback text and its Enter did not reach the runner in one frame");
  assert.ok(peer.inputs[0] === "\r" && peer.inputs[1] === paste + "\r");
  assert.deepEqual([receipt.state, receipt.result], ["delivered", "closed"]);
}));

async function gateStream({ saved }: Member, state: "open" | "close") {
  writeFileSync(gateFile, state);
  process.kill(saved().workerPid!, "SIGUSR2");
  await waitFor(async () => readFileSync(gateFile, "utf8"), text => text === state + " done");
}

async function blockAfterOptionKey(t: TestContext, env: Member, text = "stop") {
  const { manager, peer, team, sessionId, saved, output } = env;
  const until = async (reached: () => boolean | Promise<boolean>, failure: string) => {
    for (const end = Date.now() + 20_000; !await reached(); ) {
      assert.ok(Date.now() < end, failure);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  const flood = async (count: number) => {
    const before = (await manager.state(sessionId)).attention.hookErrors;
    const body = { hook_event_name: "PreToolUse", session_id: "fixture", transcript_path: "/" + "漢".repeat(4089) + ".jsonl" };
    for (let hook = 0; hook < count; hook++) peer.hook("/hook/claude", body, true);
    peer.hook("/hook/team-report", { runId: team.runId });
    await until(async () => (await manager.state(sessionId)).attention.hookErrors > before, "the worker did not answer the hooks");
  };
  await flood(1);
  await until(() => peer.replies.length === 1, "the runner received no hook reply");
  const size = Buffer.byteLength(encodeLine(peer.replies[0]));
  const count = Math.ceil(256 * 1024 / size);
  assert.ok(count <= 1000, "hook replies of " + size + " bytes cannot fill the stream before the worker stops waiting for the dialog to close");

  const shown = output("\x1b[?2004h\x1b[2J\x1b[HBash command\r\n  rm -rf build\r\n\r\nDo you want to proceed?\r\n" +
    "  1. Yes\r\n  2. Yes, and don't ask again for rm commands\r\n❯ 3. No, and tell Claude what to do differently\r\n");
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === shown, 20_000);
  const asking = await waitFor(() => manager.state(sessionId), state => Boolean(state.attention.prompt?.hash), 20_000);
  const prompt = asking.attention.prompt!;
  const feedback = { op: "answer", requestId: randomUUID(), promptId: prompt.id, revision: prompt.revision, text } as const;
  const call = () => workerCall<Receipt & { result?: string }>(manager.socketTarget, sessionId, feedback, 12_000);
  const pending = call().catch((error: WorkerError) => ({ state: error.code ? "refused" as const : "unknown" as const, result: error.code, message: error.message })).then(reply => {
    assert.notEqual(reply.result, "still-open", "the setup failed: backpressure was not established in time, " +
      "so the worker stopped waiting for the dialog to close before the hook replies had blocked the stream");
    return reply;
  });
  pending.catch(() => {});
  await until(() => peer.inputs.length === 1, "the option key did not reach the runner");
  const selected = Date.now();
  await gateStream(env, "close");
  await flood(count);
  const closedAt = Date.now();
  const closed = output("\x1b[2J\x1b[HTell Claude what to do differently:\r\n> ");
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === closed, 20_000);
  t.diagnostic("hook replies " + count + " x " + size + " bytes, dialog closed " + (closedAt - selected) + " ms after the option key");
  return { feedback, call, pending, closedAt, replies: count + 1 };
}

test("feedback waits for a blocked Sprite stream that drains inside the bound, then goes out in one frame", { timeout: 90_000 }, t => withMember(t, async env => {
  const { manager, peer, sessionId } = env;
  const { feedback, call, pending, replies } = await blockAfterOptionKey(t, env);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.deepEqual(peer.inputs, ["\r"]);
  const released = Date.now();
  await gateStream(env, "open");
  const first = await pending;
  assert.equal("message" in first && first.message, false, "the answer failed while its stream waited for a drain");
  const receipt = await waitFor(call, reply => reply.state === "delivered", 20_000);
  assert.deepEqual([receipt.state, receipt.result], ["delivered", "closed"]);
  assert.deepEqual(peer.inputs, ["\r", "\x1b[200~stop\x1b[201~\r"], "the feedback text and its Enter did not reach the runner in one frame");
  assert.equal(peer.replies.length, replies, "the feedback frame reached the runner before a hook reply the worker wrote first");
  const frame = manager.events(sessionId, 0, 200, new Set(["input-result"])).events
    .find(event => event.data.requestId === feedback.requestId && event.data.spriteFinal === true);
  assert.ok(frame, "the journal holds no final frame for the answer");
  t.diagnostic("feedback frame written " + (Date.parse(frame.at) - released) + " ms after the stream was released");
  assert.ok(Date.parse(frame.at) >= released, "the feedback frame was written before the stream drained");
  assert.equal(peer.hellos.length, 1, "the link reconnected, so the stream did not drain");
}));

const sent = "The answer was sent, but its result is unknown: ";

test("the Enter of a yes-or-no answer is held back when its letter brings up another question with the same last line in a Sprite", { timeout: 60_000 }, t => withMember(t, async env => {
  const { manager, peer, sessionId, output, send } = env;
  output("\x1b[2J\x1b[HInstall dependencies\r\n\r\nContinue? [Y/n]");
  const asking = await waitFor(() => manager.state(sessionId), state => state.attention.prompt?.kind === "yes-no", 20_000);
  const answer = { op: "answer", requestId: randomUUID(), promptId: asking.attention.prompt!.id, option: 0 } as const;
  const pending = send(answer).then(receipt => [receipt.state, receipt.result], (error: WorkerError) => [error.code, error.message]);
  await waitFor(async () => peer.inputs.length, count => count > 0);
  output("\x1b[2J\x1b[HOverwrite configuration\r\n\r\nContinue? [Y/n]");
  assert.deepEqual(await pending, [undefined, sent + "prompt-changed"]);
  assert.deepEqual(peer.inputs, ["y"], "the Enter reached a question that nobody answered");
  assert.equal((await send(answer)).state, "uncertain");
}));

for (const echo of [true, false]) test(`after a yes-or-no answer to a Sprite program that ${echo ? "echoes" : "does not echo"} the letter, the next question with the same last line has its own ID`, { timeout: 60_000 }, t => withMember(t, async env => {
  const { manager, peer, sessionId, saved, output, send } = env;
  output("\x1b[2J\x1b[HInstall dependencies\r\n\r\nContinue? [Y/n]");
  const asking = await waitFor(() => manager.state(sessionId), state => state.attention.prompt?.kind === "yes-no", 20_000);
  const answer = { op: "answer", requestId: randomUUID(), promptId: asking.attention.prompt!.id, option: 0 } as const;
  const pending = send(answer);
  await waitFor(async () => peer.inputs.length, count => count > 0);
  if (echo) output(" y");
  await waitFor(async () => peer.inputs.length, count => count > 1);
  await new Promise(resolve => setTimeout(resolve, 500));
  const next = output("\x1b[2J\x1b[HOverwrite configuration\r\n\r\nContinue? [Y/n]");
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === next);
  const receipt = await pending;
  await assert.rejects(send({ ...answer, requestId: randomUUID() }), { code: "prompt-changed" });
  assert.deepEqual([receipt.state, receipt.result], ["delivered", "closed"]);
  await waitFor(() => manager.state(sessionId), state => state.attention.prompt !== undefined && state.attention.prompt.id !== answer.promptId);
  assert.deepEqual(peer.inputs, ["y", "\r"], "an answer to the first question typed into the second");
}));

test("feedback is held back and the answer is unknown when the Sprite stream stays blocked past the bound, and nothing follows the option key", { timeout: 90_000 }, t => withMember(t, async env => {
  const { peer, send } = env;
  const { call, pending, closedAt, replies } = await blockAfterOptionKey(t, env);
  const unknown = await pending;
  const waited = Date.now() - closedAt;
  t.diagnostic("answer returned " + waited + " ms after the dialog closed");
  assert.deepEqual([unknown.state, "message" in unknown && unknown.message], ["unknown", sent + "prompt-changed"], "the option key was sent, so the answer is neither refused nor delivered");
  assert.ok(waited >= 1000, "the answer returned after " + waited + " ms, before the wait for a drain ran out");
  assert.equal(peer.hellos.length, 1, "the link reconnected, so the answer does not show a blocked stream");
  await gateStream(env, "open");
  const key = { op: "key", key: "tab", requestId: randomUUID() } as const;
  await waitFor(() => send(key), receipt => receipt.state === "delivered", 20_000);
  assert.deepEqual(peer.inputs, ["\r", "\t"], "a keystroke of the held answer followed its option key");
  assert.equal(peer.replies.length, replies);
  assert.equal((await call()).state, "uncertain");
  assert.equal(peer.hellos.length, 1);
}));

test("an answer whose link drops after the option key is unknown, and its retry says so while the link is down", { timeout: 90_000 }, t => withMember(t, async env => {
  const { manager, peer, sessionId, send } = env;
  const { feedback, call, pending } = await blockAfterOptionKey(t, env);
  peer.hold();
  for (const socket of peer.connections) socket.terminate();
  const unknown = await pending;
  assert.deepEqual([unknown.state, "message" in unknown && unknown.message], ["unknown", sent + "prompt-changed"]);
  await waitFor(() => manager.state(sessionId), state => state.status === "unavailable");
  assert.equal((await call()).state, "uncertain", "the retry of a sent answer was refused while the link was down");
  assert.equal((await send({ ...feedback, requestId: feedback.requestId.toUpperCase() })).state, "uncertain", "the receipt was not found under the ID in upper case");
  await assert.rejects(send({ ...feedback, requestId: randomUUID() }), { code: "prompt-changed" });
  await gateStream(env, "open");
  peer.release();
  await waitFor(() => manager.state(sessionId), state => state.status === "running", 20_000);
  const key = { op: "key", key: "tab", requestId: randomUUID() } as const;
  await waitFor(() => send(key), receipt => receipt.state === "delivered", 20_000);
  assert.deepEqual(peer.inputs, ["\r", "\t"], "a keystroke of the held answer followed its option key");
  assert.equal((await call()).state, "uncertain");
  assert.deepEqual(journaledAnswers(env), [feedback.requestId], "a refused answer was journaled");
}));

for (const taken of [false, true]) test(`feedback is held back and the answer is unknown when ${taken ? "another device takes control and output" : "output"} arrives while it waits for a blocked Sprite stream, and nothing is typed onto the new screen`, { timeout: 90_000 }, t => withMember(t, async env => {
  const { peer, saved, output, send, manager, sessionId } = env;
  const { call, pending, closedAt, replies } = await blockAfterOptionKey(t, env, "first line\nsecond line");
  let returned = false;
  void pending.then(() => { returned = true; }, () => {});
  await waitFor(async () => existsSync(gateFile + ".waiting"), Boolean);
  const actor = { id: "laptop", label: "Laptop" };
  const lease = taken ? await workerCall<ControlLease>(manager.socketTarget, sessionId, { op: "control", action: "claim", actor, takeover: true }) : undefined;
  const changed = output("\x1b[?2004l\x1b[2J\x1b[H> ");
  await waitFor(async () => saved().spriteOutSeq, cursor => cursor === changed, 20_000);
  assert.deepEqual(peer.inputs, ["\r"]);
  assert.equal(returned, false, "the setup failed: the worker stopped waiting for the stream before the runner read again");
  const released = Date.now();
  await gateStream(env, "open");
  const unknown = await pending;
  t.diagnostic("stream released " + (released - closedAt) + " ms after the dialog closed, answer returned " + (Date.now() - released) + " ms later");
  assert.deepEqual([unknown.state, "message" in unknown && unknown.message], ["unknown", sent + (taken ? "control-lost" : "The Sprite screen changed while feedback was waiting.")],
    "the worker typed " + JSON.stringify(peer.inputs.slice(1)) + " onto a screen that changed while it waited, or refused an answer whose option key was sent");
  assert.equal(peer.hellos.length, 1, "the link reconnected, so the answer does not show output that arrived during the wait");
  const key = { op: "key", key: "tab", requestId: randomUUID(), ...(lease ? { actor, leaseId: lease.id } : {}) } as const;
  await waitFor(() => send(key), receipt => receipt.state === "delivered", 20_000);
  assert.deepEqual(peer.inputs, ["\r", "\t"], "a keystroke of the held answer followed its option key");
  assert.equal(peer.replies.length, replies);
  assert.equal((await call()).state, "uncertain");
  assert.equal(peer.hellos.length, 1);
}));
