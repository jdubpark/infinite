import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Duplex, Transform } from "node:stream";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { SpriteLinkClient, type SpriteLinkOptions } from "../packages/host/src/sprites/link-client.js";
import type { HostFrame, OutRecord } from "../packages/host/src/sprites/link-protocol.js";
import { projectRecordForVersion } from "../packages/host/src/sprites/runner-link.js";

const fakeProvider = String.raw`
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

const print = value => process.stdout.write(value + "\n");
const token = process.env.INFINITE_HOOK_TOKEN;
const url = process.env.INFINITE_HOOK_URL;
if (!token || !url || process.env.SERVER_ONLY) process.exit(99);
process.stdin.setRawMode(true);
process.stdout.once("resize", () => print("size=" + process.stdout.getWindowSize().join("x")));
const lines = createInterface({ input: process.stdin, terminal: false });
let client;
async function post(path, bearer = token, body = JSON.stringify({ path, note: "π" })) {
  client = new AbortController();
  const start = Date.now();
  try {
    const response = await fetch(url + "/" + path, {
      method: "POST", body,
      headers: { Authorization: "Bearer " + bearer }, signal: client.signal,
    });
    print(JSON.stringify([response.status, response.headers.get("content-type"), await response.text()]));
    if (process.env.OFFLINE) print("elapsed=" + (Date.now() - start));
  } catch (error) { print(error.name); }
}

lines.on("line", async line => {
  if (line === "gateway") return print("gateway=" + (process.env.ANTHROPIC_BASE_URL === new URL(url).origin + "/gateway/messages_test"));
  if (line === "abort") return client.abort();
  if (line === "unauthorized") return post("claude", "invalid");
  if (line.startsWith("post ")) return post(line.slice(5));
  if (line.startsWith("bytes ")) return post("claude", token, "a".repeat(Number(line.slice(6))));
  if (line.startsWith("exit ")) return process.exit(Number(line.slice(5)));
  if (line === "bulk") return print("x".repeat(3 * 1024 * 1024) + "end");
  if (line === "burst") {
    for (let i = 0; i < 50; i++) {
      print("part=" + i);
      if (i === 2) while (!existsSync("resume")) await new Promise(resolve => setTimeout(resolve, 10));
    }
    return print("done");
  }
  print("received=" + line);
});
print("ready=" + process.argv[2] + " " + process.stdout.columns + "x" + process.stdout.rows);
if (process.env.OFFLINE) await post("team-report");
`;

const runner = resolve("packages/host/src/sprites/runner.ts");
const timeout = { timeout: 45000 };
const empty = { status: 204, type: "", body: "" };
const input = (n: number, line: string) => ({ k: "i" as const, n, d: Buffer.from(line + "\n").toString("base64") });

async function until(check: () => boolean, description: string, waitMs = 15000) {
  const end = performance.now() + waitMs;
  while (!check()) {
    if (performance.now() > end) throw new Error("Timed out waiting for " + description);
    await delay(15);
  }
}

function output(records: OutRecord[]) {
  return Buffer.concat(records.flatMap(record => record.k === "o" ? [Buffer.from(record.d, "base64")] : []))
    .toString().replaceAll("\r", "");
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function fixture(t: TestContext, options: {
  offline?: boolean;
  claude?: boolean;
  missingCommand?: boolean;
  quickReconnect?: boolean;
  warnRejections?: boolean;
  silenceMs?: number;
  hookWaitMs?: number;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sprite-"));
  const cwd = dir;
  const instance = randomUUID();
  const log = join(dir, "out.jsonl");
  const script = join(cwd, "provider.mjs");
  const token = join(dir, "hook.token");
  const argv = [process.execPath, script, "initial"];
  const children: ChildProcessWithoutNullStreams[] = [];
  const clients: SpriteLinkClient[] = [];
  let diagnostic = "";

  const run = (mode: "serve" | "attach") => {
    const child = spawn(process.execPath, [...(options.warnRejections ? ["--unhandled-rejections=warn"] : []), "--import", "tsx", runner, mode, "--dir", dir], {
      env: { ...process.env, SERVER_ONLY: "1" },
    });
    child.stderr.on("data", data => { diagnostic += data; });
    children.push(child);
    return child;
  };
  const kill = async (child: ChildProcessWithoutNullStreams) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const ended = once(child, "exit");
    child.kill("SIGKILL");
    await ended;
  };
  t.after(async () => {
    for (const client of clients) client.close();
    await Promise.all(children.map(kill));
    if (diagnostic) t.diagnostic(diagnostic);
    rmSync(dir, { recursive: true, force: true });
  });

  writeFileSync(script, fakeProvider);
  if (options.claude) writeFileSync(join(cwd, "wait.mjs"), `
    import { existsSync } from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    while (existsSync("hold-trust")) await delay(10);
  `);
  writeFileSync(join(dir, "launch.json"), JSON.stringify({
    argv: options.missingCommand ? [join(dir, "missing-command")] : argv, cwd, cols: 93, rows: 27,
    env: {
      HOME: cwd, ...(options.offline ? { OFFLINE: "1" } : {}),
      ...(options.claude ? { NODE_OPTIONS: "--import=./wait.mjs" } : {}),
    },
    testOwnAccount: true,
    silenceMs: options.silenceMs,
    hookWaitMs: options.offline ? 125 : options.hookWaitMs,
    ...(options.claude ? { provider: "claude", gateways: [{ env: "ANTHROPIC_BASE_URL", connector: "messages_test" }] } : {}),
  }), { mode: 0o600 });

  const records = (): OutRecord[] => !existsSync(log) ? [] : readFileSync(log, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line));
  const serve = async () => {
    const previous = existsSync(token) && readFileSync(token, "utf8");
    const service = run("serve");
    await until(() => {
      if (service.exitCode !== null) throw new Error(diagnostic);
      return existsSync(token) && readFileSync(token, "utf8") !== previous && existsSync(join(dir, "attach.sock"));
    }, "runner service");
    return service;
  };

  const attach = () => {
    const child = run("attach");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => {
      const line = await lines.next();
      assert.ok(!line.done, diagnostic || "attach ended");
      return JSON.parse(line.value);
    };
    const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n");
    return { child, send, next };
  };

  const raw = async (outFrom = 0, inNext = 1, epoch = 1, owner = instance) => {
    const remote = attach();
    remote.send({ hello: { v: 2, epoch, instance: owner, outFrom, inNext } });
    const { hello } = await remote.next();
    assert.ok(hello);
    return { ...remote, hello };
  };

  function link(opts: Partial<Omit<SpriteLinkOptions, "open">> = {}) {
    let attachment: ChildProcessWithoutNullStreams;
    let reconnect: Promise<void> | undefined;
    const states: string[] = [];
    const delivered: OutRecord[] = [];
    const transmitted: HostFrame[] = [];
    let discard = false;
    const client = new SpriteLinkClient({
      epoch: opts.epoch ?? 1,
      outFrom: opts.outFrom ?? 0,
      async open(signal) {
        if (reconnect) await reconnect;
        signal.throwIfAborted();
        const socket = options.quickReconnect && reconnect ? createConnection(join(dir, "attach.sock")) : undefined;
        if (!socket) attachment = run("attach");
        const writable = socket ?? attachment.stdin;
        const readable = socket ?? attachment.stdout;
        const outbound = new Transform({
          transform(chunk, _encoding, callback) {
            for (const line of chunk.toString().trimEnd().split("\n")) {
              const frame = JSON.parse(line);
              if (frame.k) transmitted.push(frame);
            }
            callback(null, discard ? undefined : chunk);
          },
        });
        outbound.pipe(writable);
        writable.on("error", () => outbound.destroy());
        return Duplex.from({ writable: outbound, readable });
      },
      async onRecord(record) {
        await opts.onRecord?.(record);
        delivered.push(record);
      },
      onHook: opts.onHook ?? (async () => empty),
      onState(event) {
        states.push(event.state);
        opts.onState?.(event);
      },
    });
    clients.push(client);
    const text = () => output(delivered);
    const seen = (part: string) => until(() => text().includes(part), part);
    const disconnect = async () => {
      const blocked = gate();
      reconnect = blocked.wait;
      const before = states.length;
      await kill(attachment);
      await until(() => states.slice(before).includes("down"), "link down");
      return blocked.release;
    };
    return { client, disconnect, delivered, states, text, seen, transmitted, discard: (value: boolean) => { discard = value; } };
  }

  const service = await serve();
  return { service, serve, run, kill, records, attach, raw, link, log, token, dir, instance, argv };
}

test("a killed attachment replays the missing PTY bytes exactly once and resumes live output", timeout, async t => {
  const f = await fixture(t);
  const link = f.link();
  await link.seen("ready=initial 93x27");
  link.client.write("burst\n");
  await link.seen("part=2\n");
  const resume = await link.disconnect();
  const deliveredAtDisconnect = link.delivered.length;
  writeFileSync(join(f.dir, "resume"), "");
  await until(() => output(f.records()).includes("done\n"), "offline burst");
  const offline = f.records().slice(deliveredAtDisconnect);
  assert.ok(offline.length > 0);
  assert.match(output(offline), /part=49\ndone\n/);
  resume();
  await link.seen("done\n");
  assert.deepEqual(link.delivered.slice(deliveredAtDisconnect), offline);
  link.client.write("after\n");
  await link.seen("received=after\n");
  assert.equal(link.states.at(-1), "up");
  assert.deepEqual(link.text().trim().split("\n"), [
    "ready=initial 93x27", ...Array.from({ length: 50 }, (_, i) => "part=" + i), "done", "received=after",
  ]);
  assert.deepEqual(link.delivered, f.records().map(record => projectRecordForVersion(record, 2)));
  assert.deepEqual(link.delivered.map(record => record.n), link.delivered.map((_, i) => i + 1));
});

test("a slow attachment receives a live 3 MiB burst and replays it from an earlier cursor without gaps", { timeout: 120000 }, async t => {
  const f = await fixture(t, { silenceMs: 90000 });
  await until(() => output(f.records()).includes("ready=initial 93x27\n"), "provider startup");
  const from = f.records().length;
  const fd = openSync(f.log, "r");
  t.after(() => closeSync(fd));
  let offset = statSync(f.log).size;
  let partial = "";
  let tail = "";
  const endsWith = (expected: string) => {
    const bytes = Buffer.alloc(Math.min(256 * 1024, statSync(f.log).size - offset));
    if (bytes.length) {
      const count = readSync(fd, bytes, 0, bytes.length, offset);
      offset += count;
      const lines = (partial + bytes.toString("utf8", 0, count)).split("\n");
      partial = lines.pop()!;
      tail = (tail + output(lines.map(line => JSON.parse(line)))).slice(-128);
    }
    return tail.endsWith(expected);
  };
  const readThrough = async (remote: ReturnType<typeof f.attach>, start: number, ack: number) => {
    const expected = f.records().slice(start);
    remote.child.stdout.resume();
    let received = 0;
    let acknowledged = false;
    while (received < expected.length || !acknowledged) {
      const frame = await remote.next();
      if ("ack" in frame) {
        assert.equal(frame.ack, ack);
        acknowledged = true;
      } else {
        assert.equal(frame.n, start + received + 1);
        assert.deepEqual(frame, expected[received++]);
      }
    }
    remote.send({ p: ack });
    assert.deepEqual(await remote.next(), { q: ack });
  };
  const live = await f.raw(from);
  live.child.stdout.pause();
  live.send(input(1, "bulk"));
  await until(() => endsWith("end\n"), "durable burst", 75000);
  assert.ok(output(f.records().slice(from)) === "x".repeat(3 * 1024 * 1024) + "end\n");
  await readThrough(live, from, 1);
  await f.kill(live.child);

  const lastOut = f.records().length;
  const replay = f.attach();
  replay.child.stdout.pause();
  replay.send({ hello: { v: 2, epoch: 1, instance: f.instance, outFrom: from, inNext: 2 } });
  replay.send(input(2, "during-replay"));
  await until(() => endsWith("received=during-replay\n"), "output while replay is blocked");
  replay.child.stdout.resume();
  assert.deepEqual(await replay.next(), { hello: { v: 2, lastApplied: 1, lastOut, pending: [] } });
  await readThrough(replay, from, 2);
  const cursor = f.records().length;
  replay.send(input(3, "live"));
  await until(() => endsWith("received=live\n"), "live output after replay");
  await readThrough(replay, cursor, 3);
});

test("a rejected async record callback leaves the cursor on its last successful record", timeout, async t => {
  const f = await fixture(t);
  const attempts: number[] = [];
  const link = f.link({
    async onRecord(record) {
      attempts.push(record.n);
      if (attempts.length === 2) {
        await delay(20);
        throw new Error("journal flush failed");
      }
    },
  });
  await link.seen("ready=initial 93x27\n");
  assert.deepEqual(attempts.slice(0, 3), [1, 2, 2]);
  assert.deepEqual(link.delivered, f.records().map(record => projectRecordForVersion(record, 2)));
});

test("the client retries unacknowledged input and the runner ignores duplicates and gaps", timeout, async t => {
  const f = await fixture(t);
  const link = f.link();
  await link.seen("ready=initial");
  link.client.write("first\n");
  await link.seen("received=first\n");
  link.discard(true);
  link.client.write("second\n");
  await until(() => link.transmitted.some(frame => frame.n === 2), "unacknowledged input");
  const resume = await link.disconnect();
  link.discard(false);
  link.client.write("third\n");
  resume();
  await link.seen("received=third\n");
  const retries = link.transmitted.filter(frame => frame.n === 2);
  assert.ok(retries.length >= 2);
  for (const frame of retries) assert.deepEqual(frame, input(2, "second"));
  assert.deepEqual(link.text().match(/received=.*/g), ["received=first", "received=second", "received=third"]);
  link.client.close();
  const remote = await f.raw(f.records().length, 3, 2);
  assert.equal(remote.hello.lastApplied, 3);
  remote.send(input(3, "third"));
  assert.deepEqual(await remote.next(), { ack: 3 });
  remote.send(input(5, "early"));
  assert.deepEqual(await remote.next(), { ack: 3 });
  remote.send(input(4, "fourth"));
  assert.deepEqual(await remote.next(), { ack: 4 });
  await until(() => output(f.records()).includes("received=fourth\n"), "ordered input");
  assert.deepEqual(output(f.records()).match(/received=.*/g), ["received=first", "received=second", "received=third", "received=fourth"]);
});

test("the local hook bearer, full path, status, content type and body survive a round trip", timeout, async t => {
  const f = await fixture(t, { claude: true });
  const requests: [string, string][] = [];
  const link = f.link({
    async onHook({ path, body }) {
      requests.push([path, body]);
      if (path.endsWith("check/7")) return { status: 403, type: "text/plain; charset=utf-8", body: "refused π" };
      if (path.endsWith("request/7")) return { status: 200, type: "application/json", body: "{}" };
      return empty;
    },
  });
  await link.seen("ready=initial");
  assert.equal(statSync(f.token).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(f.dir, ".claude.json"), "utf8")).projects[f.dir].hasTrustDialogAccepted, true);
  link.client.write("gateway\n");
  await link.seen("gateway=true");
  link.client.write("unauthorized\n");
  await link.seen('[401,null,""]');
  link.client.write("post team-report\n");
  await link.seen('[204,null,""]');
  link.client.write("post permission-check/7\n");
  await link.seen('[403,"text/plain; charset=utf-8","refused π"]');
  link.client.write("post permission-request/7\n");
  await link.seen('[200,"application/json","{}"]');
  assert.deepEqual(requests, ["team-report", "permission-check/7", "permission-request/7"]
    .map(path => ["/hook/" + path, JSON.stringify({ path, note: "π" })]));
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /permission-request|team-report|refused/);
});

test("hooks reject bodies above 256 KiB with 413 and bound pending bytes with 503", timeout, async t => {
  const f = await fixture(t);
  const held = gate();
  const sizes: number[] = [];
  const link = f.link({
    async onHook({ body }) {
      sizes.push(Buffer.byteLength(body));
      await held.wait;
      return empty;
    },
  });
  await link.seen("ready=initial");
  link.client.write("bytes 262145\n");
  await link.seen('[413,null,""]');
  assert.deepEqual(sizes, []);
  link.client.write("bytes 262144\n".repeat(16));
  await link.seen('[503,null,""]');
  await until(() => sizes.length >= 15, "pending hooks");
  assert.deepEqual(sizes, Array(15).fill(256 * 1024));
  const responses = () => link.text().split("\n").filter(line => line === '[204,null,""]').length;
  held.release();
  await until(() => responses() === 15, "the fifteen pending responses");
  link.client.write("bytes 262144\n");
  await until(() => responses() === 16, "capacity after the pending responses");
  assert.equal(sizes.length, 16);
});

test("a hook expires offline with 503 and never reaches the later host", timeout, async t => {
  const f = await fixture(t, { offline: true });
  await until(() => /elapsed=\d+\n/.test(output(f.records())), "offline hook timeout");
  const elapsed = Number(output(f.records()).match(/elapsed=(\d+)/)?.[1]);
  assert.ok(elapsed >= 120 && elapsed < 5000, String(elapsed));
  let calls = 0;
  const link = f.link({ onHook: async () => { calls++; return empty; } });
  await link.seen('[503,null,""]');
  link.client.write("barrier\n");
  await link.seen("received=barrier");
  assert.equal(calls, 0);
});

test("a silent attachment times out and the outstanding hook expires offline with 503", timeout, async t => {
  const f = await fixture(t, { silenceMs: 10000, hookWaitMs: 150 });
  await until(() => output(f.records()).includes("ready=initial 93x27\n"), "provider startup");
  const remote = await f.raw(f.records().length);
  const closed = once(remote.child, "exit");
  const started = performance.now();
  remote.send(input(1, "post team-report"));
  assert.deepEqual(await remote.next(), { ack: 1 });
  assert.partialDeepStrictEqual(await remote.next(), { k: "h", path: "/hook/team-report" });
  await closed;
  await until(() => output(f.records()).includes('[503,null,""]'), "hook expiry after silence");
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 10100 && elapsed < 30000, String(elapsed));
});

test("the host caches a reply while offline and aborts cancelled work even while output is blocked", timeout, async t => {
  const f = await fixture(t, { quickReconnect: true });
  const pending = gate();
  const blocked = gate();
  const called: string[] = [];
  let answered = false;
  let cancelled = false;
  let holding = false;
  let pauseOutput = false;
  const link = f.link({
    async onRecord(record) {
      if (record.k === "o" && pauseOutput) {
        holding = true;
        await blocked.wait;
      }
    },
    async onHook({ path }, signal) {
      called.push(path);
      if (path.endsWith("claude")) {
        await pending.wait;
        answered = true;
        return { status: 200, type: "text/plain", body: "once" };
      }
      await once(signal, "abort");
      cancelled = true;
      return empty;
    },
  });
  await link.seen("ready=initial");
  link.client.write("post claude\n");
  await until(() => called.length === 1, "first hook");
  const resume = await link.disconnect();
  pending.release();
  await nextTurn();
  assert.ok(answered);
  assert.equal(link.states.at(-1), "down");
  assert.ok(!link.transmitted.some(frame => frame.k === "hr"));
  resume();
  await link.seen('[200,"text/plain","once"]');
  assert.deepEqual(called, ["/hook/claude"]);
  assert.equal(link.states.at(-1), "up");
  link.client.write("post team-report\n");
  await until(() => called.length === 2, "second hook");
  pauseOutput = true;
  link.client.write("hold\n");
  await until(() => holding, "blocked output callback");
  link.client.write("abort\n");
  await until(() => cancelled, "hook cancellation during blocked output");
  blocked.release();
  await link.seen("AbortError");
  link.client.write("barrier\n");
  await link.seen("received=barrier");
  const replies = link.transmitted.filter(frame => frame.k === "hr");
  assert.ok(replies.length >= 1);
  for (const frame of replies) assert.deepEqual(frame, replies[0]);
});

test("a restarted runner cancels a stale host job and retires a queued reply before sending new work", timeout, async t => {
  const f = await fixture(t);
  const called: string[] = [];
  let cancelled = false;
  const link = f.link({
    async onHook({ path }, signal) {
      called.push(path);
      if (path === "/hook/claude") {
        await once(signal, "abort");
        cancelled = true;
      } else {
        link.discard(true);
      }
      return empty;
    },
  });
  await link.seen("ready=initial");
  link.client.write("post claude\n");
  await until(() => called.includes("/hook/claude"), "in-flight hook");
  link.client.write("post team-report\n");
  await until(() => link.transmitted.some(frame => frame.k === "hr"), "unacknowledged reply");
  const resume = await link.disconnect();
  const sent = link.transmitted.length;
  assert.equal(cancelled, false);
  await f.kill(f.service);
  await f.serve();
  link.discard(false);
  const argv = [...f.argv.slice(0, 2), "restarted"];
  link.client.relaunch(argv);
  resume();
  await until(() => cancelled, "stale job cancellation at welcome");
  await link.seen("ready=restarted");
  link.client.write("barrier\n");
  await link.seen("received=barrier\n");
  const after = link.transmitted.slice(sent);
  assert.ok(!after.some(frame => frame.k === "hr"));
  assert.deepEqual(after[0], { k: "relaunch", n: 3, argv });
  assert.deepEqual(called, ["/hook/claude", "/hook/team-report"]);
});

test("a lost hook response reuses its sequence and a signal records the terminating signal", timeout, async t => {
  const f = await fixture(t, { quickReconnect: true });
  let calls = 0;
  const link = f.link({
    async onHook() {
      calls++;
      link.discard(true);
      return empty;
    },
  });
  await link.seen("ready=initial");
  link.client.write("post team-report\n");
  await until(() => link.transmitted.some(frame => frame.k === "hr"), "dropped hook reply");
  const resume = await link.disconnect();
  link.discard(false);
  resume();
  await link.seen('[204,null,""]');
  link.client.signal("SIGKILL");
  await until(() => link.delivered.at(-1)?.k === "x", "signal exit");
  assert.partialDeepStrictEqual(link.delivered.at(-1), { signal: constants.signals.SIGKILL, lost: false });
  const replies = link.transmitted.filter(frame => frame.k === "hr");
  assert.equal(calls, 1);
  assert.ok(replies.length >= 2);
  for (const frame of replies) assert.deepEqual(frame, replies[0]);
});

test("resize survives exit and recovery of a relaunch intent trims a torn line without repeating the start", timeout, async t => {
  const f = await fixture(t);
  const first = f.link();
  await first.seen("ready=initial");
  first.client.resize(108, 32);
  await first.seen("size=108x32\n");
  first.client.relaunch([...f.argv.slice(0, 2), "premature"]);
  first.client.write("exit 17\n");
  await until(() => first.delivered.at(-1)?.k === "x", "exit record");
  assert.equal(first.delivered.filter(record => record.k === "started").length, 1);
  assert.partialDeepStrictEqual(first.delivered.at(-1), { k: "x", code: 17, signal: null, lost: false, drain: "skipped", tailComplete: true });
  const relaunchAfter = first.delivered.at(-1)!.n;
  first.client.resize(124, 37);
  const resume = [...f.argv.slice(0, 2), "resume"];
  first.client.relaunch(resume);
  await first.seen("ready=resume 124x37\n");
  first.client.close();
  const before = f.records();
  const bytes = readFileSync(f.log, "utf8");
  await f.kill(f.service);
  const checkpoint = join(f.dir, "in.json");
  const saved = JSON.parse(readFileSync(checkpoint, "utf8"));
  assert.match(saved.instance, /^[0-9a-f-]{36}$/);
  assert.deepEqual(saved, { attempt: 2, epoch: 1, instance: saved.instance, lastApplied: 5, size: { cols: 124, rows: 37 } });
  writeFileSync(checkpoint, JSON.stringify({ ...saved, lastApplied: 4, relaunchAfter }));
  const torn = checkpoint + "." + randomUUID();
  writeFileSync(torn, '{"lastApplied":', { mode: 0o600 });
  writeFileSync(checkpoint + ".launch", "keep", { mode: 0o600 });
  appendFileSync(f.log, '{"k":"o","n":');
  await f.serve();
  assert.equal(existsSync(torn), false);
  assert.equal(readFileSync(checkpoint + ".launch", "utf8"), "keep");
  const remote = await f.raw(before.length, 5, 1, saved.instance);
  assert.deepEqual(remote.hello, { v: 2, lastApplied: 5, lastOut: before.length + 1, pending: [] });
  const lost = await remote.next();
  assert.partialDeepStrictEqual(lost, { k: "x", n: before.length + 1, code: null, signal: null, lost: true, tailComplete: false, drain: "skipped" });
  const recovered = readFileSync(f.log, "utf8");
  assert.ok(recovered.startsWith(bytes));
  assert.ok(recovered.endsWith("\n"));
  assert.deepEqual(JSON.parse(recovered.slice(bytes.length)), lost);
  remote.send({ k: "relaunch", n: 5, argv: resume });
  assert.deepEqual(await remote.next(), { ack: 5 });
  remote.send(input(6, "barrier"));
  assert.deepEqual(await remote.next(), { ack: 6 });
  assert.deepEqual(f.records(), [...before, lost]);
  remote.send({ k: "relaunch", n: 7, argv: resume });
  assert.partialDeepStrictEqual(await remote.next(), { k: "started", cols: 124, rows: 37 });
  assert.deepEqual(await remote.next(), { ack: 7 });
});

test("Claude trust queues later input but keeps answering pings", timeout, async t => {
  const f = await fixture(t, { claude: true });
  await until(() => output(f.records()).endsWith("ready=initial 93x27\n"), "provider startup");
  const remote = await f.raw(f.records().length);
  remote.send(input(1, "exit 0"));
  assert.deepEqual(await remote.next(), { ack: 1 });
  const exit = await remote.next();
  assert.equal(exit.k, "x");
  const hold = join(f.dir, "hold-trust");
  writeFileSync(hold, "");
  const checkpoint = () => JSON.parse(readFileSync(join(f.dir, "in.json"), "utf8"));
  remote.send({ k: "relaunch", n: 2, argv: f.argv });
  await until(() => checkpoint().relaunchAfter === exit.n, "durable relaunch intent");
  remote.send({ k: "z", n: 3, cols: 99, rows: 30 });
  remote.send({ p: 23 });
  assert.deepEqual(await remote.next(), { q: 23 });
  assert.equal(checkpoint().lastApplied, 1);
  const waiting = createConnection(join(f.dir, "attach.sock"));
  t.after(() => { waiting.destroy(); });
  const replies = createInterface({ input: waiting })[Symbol.asyncIterator]();
  waiting.write(JSON.stringify({ hello: { v: 2, epoch: 1, instance: randomUUID(), outFrom: exit.n, inNext: 2 } }) + "\n");
  waiting.write('{"p":42}\n');
  assert.deepEqual(JSON.parse((await replies.next()).value), { q: 42 });
  waiting.destroy();
  rmSync(hold);
  assert.partialDeepStrictEqual(await remote.next(), { k: "started", cols: 93, rows: 27 });
  assert.deepEqual(await remote.next(), { ack: 2 });
  assert.deepEqual(await remote.next(), { ack: 3 });
  assert.deepEqual(checkpoint().size, { cols: 99, rows: 30 });
});

test("an interrupted relaunch with an intent but no start record is retried once", timeout, async t => {
  const f = await fixture(t, { claude: true });
  await until(() => output(f.records()).endsWith("ready=initial 93x27\n"), "provider startup");
  const remote = await f.raw(f.records().length);
  remote.send(input(1, "exit 0"));
  assert.deepEqual(await remote.next(), { ack: 1 });
  const exit = await remote.next();
  assert.equal(exit.k, "x");
  const hold = join(f.dir, "hold-trust");
  writeFileSync(hold, "");
  const frame = { k: "relaunch", n: 2, argv: f.argv };
  remote.send(frame);
  const checkpoint = join(f.dir, "in.json");
  await until(() => JSON.parse(readFileSync(checkpoint, "utf8")).relaunchAfter === exit.n, "launch intent");
  await f.kill(f.service);
  rmSync(hold);
  await f.serve();
  const resumed = await f.raw(exit.n, 2);
  assert.equal(resumed.hello.lastApplied, 1);
  resumed.send(frame);
  assert.partialDeepStrictEqual(await resumed.next(), { k: "started", n: exit.n + 1 });
  assert.deepEqual(await resumed.next(), { ack: 2 });
  await until(() => output(f.records().slice(exit.n)).includes("ready=initial 93x27"), "retried launch");
  assert.equal(f.records().filter(record => record.k === "started").length, 2);
});

test("a failed first command is durable, keeps the service attachable and waits for an explicit retry", timeout, async t => {
  const f = await fixture(t, { missingCommand: true });
  const initial = await f.raw();
  const failure = await initial.next();
  assert.deepEqual(failure, {
    k: "x", n: 1, t: failure.t, failed: "start", error: "Provider start failed", code: null, signal: null,
    lost: false, tailComplete: false, drain: "skipped",
  });
  await f.kill(f.service);
  await f.serve();
  assert.deepEqual(f.records(), [failure]);
  const after = await f.raw(1);
  after.send({ k: "relaunch", n: 1, argv: f.argv });
  assert.partialDeepStrictEqual(await after.next(), { k: "started", n: 2 });
  assert.deepEqual(await after.next(), { ack: 1 });
  await until(() => output(f.records()).includes("ready=initial 93x27"), "successful retry");
});

test("the private lock excludes a second runner and a failed checkpoint terminates the service", timeout, async t => {
  const f = await fixture(t, { warnRejections: true });
  const duplicate = f.run("serve");
  assert.deepEqual(await once(duplicate, "exit"), [1, null]);
  const remote = await f.raw();
  for (const name of ["lock.sock", "attach.sock", "in.json", "out.jsonl", "hook.token"]) {
    const info = statSync(join(f.dir, name));
    assert.equal(info.uid, process.geteuid!());
    assert.equal(info.mode & 0o777, 0o600);
  }
  const file = join(f.dir, "in.json");
  rmSync(file);
  mkdirSync(file);
  const exit = once(f.service, "exit");
  remote.send({ k: "z", n: 1, cols: 80, rows: 25 });
  assert.deepEqual(await exit, [1, null]);
});

test("a missing command or directory records a start failure and the same link can launch again", timeout, async t => {
  const f = await fixture(t);
  const link = f.link();
  await link.seen("ready=initial");
  link.client.write("exit 0\n");
  await until(() => link.delivered.at(-1)?.k === "x", "initial exit");
  const states = link.states.length;
  for (const command of [join(f.dir, "missing-executable"), f.dir]) {
    const cursor = link.delivered.length;
    link.client.relaunch([command]);
    await until(() => link.delivered.length > cursor, "relaunch result");
    const failure = link.delivered[cursor];
    assert.ok(failure.k === "x" && failure.error && failure.error.length <= 200);
    assert.ok(!failure.error.includes(f.dir));
    assert.partialDeepStrictEqual(failure, { failed: "start", code: null, signal: null, lost: false });
    assert.deepEqual(f.records().slice(cursor), [failure]);
  }
  link.client.relaunch([...f.argv.slice(0, 2), "retry"]);
  await link.seen("ready=retry");
  link.client.write("alive\n");
  await link.seen("received=alive\n");
  assert.equal(f.service.exitCode, null);
  assert.equal(f.service.signalCode, null);
  assert.ok(!link.states.slice(states).includes("down"));
});

test("a newer host displaces the first and rejects stale epochs and incompatible hellos without losing its link", timeout, async t => {
  const f = await fixture(t);
  await until(() => output(f.records()).includes("ready=initial 93x27\n"), "provider startup");
  const first = await f.raw(f.records().length);
  const closed = once(first.child, "exit");
  const second = await f.raw(f.records().length, 1, 8);
  await closed;
  const reject = async (epoch: number, v: number | undefined, code: string) => {
    const stale = f.attach();
    const exit = once(stale.child, "exit");
    stale.send({ hello: { epoch, instance: randomUUID(), v, outFrom: f.records().length, inNext: 1 } });
    const { e } = await stale.next();
    assert.equal(e.code, code);
    assert.ok(typeof e.message === "string" && e.message.length > 0);
    await exit;
  };
  await reject(7, 2, "epoch");
  await reject(8, 2, "epoch");
  await reject(9, 1, "version");
  await reject(9, 4, "version");
  await reject(9, undefined, "version");
  second.send(input(1, "attached"));
  assert.deepEqual(await second.next(), { ack: 1 });
  await until(() => output(f.records()).includes("received=attached\n"), "second attachment");
  const ended = once(second.child, "exit");
  second.child.stdin.end();
  await ended;
  await f.kill(f.service);
  await f.serve();
  await reject(7, 2, "epoch");
  await reject(8, 2, "epoch");
  const resumed = await f.raw(f.records().length, 2, 8);
  assert.equal(resumed.hello.lastApplied, 1);
  resumed.send({ p: 17 });
  assert.deepEqual(await resumed.next(), { q: 17 });
  resumed.send({ k: "s", signal: "SIGABRT", n: 2 });
  assert.equal((await resumed.next()).e.code, "frame");
});

test("the nonroot CLI refuses unsafe account, timeout, state directory and launch file settings", timeout, t => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-refused-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "spec.json");
  const spec = { argv: [process.execPath], cwd: dir, cols: 80, rows: 24, env: {} };
  const write = (extra: object) => writeFileSync(file, JSON.stringify({ ...spec, ...extra }), { mode: 0o600 });
  const refused = (command: string, target = dir, launch = file) => {
    const args = ["--import", "tsx", runner, command, "--dir", target];
    if (command === "serve") args.push("--argv-file", launch);
    const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(!existsSync(join(dir, "attach.sock")));
    assert.ok(!existsSync(join(dir, "out.jsonl")));
    return result.stderr;
  };
  write({ user: { uid: 123, gid: 123, name: "agent", home: dir } });
  assert.match(refused("serve"), /Sprite provider account requires a root runner/);
  write({});
  assert.match(refused("serve"), /Expected explicit test account opt-in/);
  write({ testOwnAccount: true, silenceMs: 9999 });
  assert.match(refused("serve"), /Could not start Sprite runner/);
  write({ testOwnAccount: true });
  const linked = join(dir, "linked");
  symlinkSync(file, linked);
  assert.match(refused("serve", dir, linked), /Could not start Sprite runner/);
  chmodSync(file, 0o640);
  assert.match(refused("serve"), /Expected a private Sprite launch file/);
  chmodSync(file, 0o600);
  const alias = join(dir, "alias");
  symlinkSync(dir, alias);
  assert.match(refused("serve", alias), /Expected a private Sprite runner directory/);
  chmodSync(dir, 0o750);
  assert.match(refused("serve"), /Expected a private Sprite runner directory/);
  assert.match(refused("attach"), /Expected a private Sprite runner directory/);
});
