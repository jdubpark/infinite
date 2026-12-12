import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Duplex, Transform } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SpriteLinkClient, type SpriteLinkOptions } from "../packages/host/src/sprites/link-client.js";
import type { HostFrame, OutRecord } from "../packages/host/src/sprites/link-protocol.js";

const fakeProvider = String.raw`
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const print = value => process.stdout.write(value + "\n");
const token = process.env.INFINITE_HOOK_TOKEN;
const url = process.env.INFINITE_HOOK_URL;
if (token !== readFileSync("hook.token", "utf8") || process.env.SERVER_ONLY) process.exit(99);
process.stdin.setRawMode(true);
const lines = createInterface({ input: process.stdin, terminal: false });
let client;
async function post(path, bearer = token) {
  client = new AbortController();
  const start = Date.now();
  try {
    const response = await fetch(url + "/" + path, {
      method: "POST", body: JSON.stringify({ path, note: "π" }),
      headers: { Authorization: "Bearer " + bearer }, signal: client.signal,
    });
    print(JSON.stringify([response.status, response.headers.get("content-type"), await response.text()]));
    if (process.env.OFFLINE) print("elapsed=" + (Date.now() - start));
  } catch (error) { print(error.name); }
}

lines.on("line", async line => {
  if (line === "abort") return client.abort();
  if (line === "unauthorized") return post("claude", "invalid");
  if (line.startsWith("post ")) return post(line.slice(5));
  if (line.startsWith("exit ")) return process.exit(Number(line.slice(5)));
  if (line === "burst") {
    for (let i = 0; i < 50; i++) {
      print("part=" + i);
      await new Promise(resolve => setTimeout(resolve, 10));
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

async function until(check: () => boolean, description: string) {
  const end = performance.now() + 15000;
  while (!check()) {
    if (performance.now() > end) throw new Error("Timed out waiting for " + description);
    await delay(15);
  }
}

function output(records: OutRecord[]) {
  return Buffer.concat(records.flatMap(record => record.k === "o" ? [Buffer.from(record.d, "base64")] : []))
    .toString().replaceAll("\r", "");
}

async function fixture(t: TestContext, options: { offline?: boolean; claude?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sprite-"));
  const log = join(dir, "out.jsonl");
  const script = join(dir, "provider.mjs");
  const token = join(dir, "hook.token");
  const argv = [process.execPath, script, "initial"];
  const children: ChildProcessWithoutNullStreams[] = [];
  const clients: SpriteLinkClient[] = [];
  let diagnostic = "";
  writeFileSync(script, fakeProvider);
  writeFileSync(join(dir, "launch.json"), JSON.stringify({
    argv, cwd: dir, cols: 93, rows: 27, env: { HOME: dir, ...(options.offline ? { OFFLINE: "1" } : {}) },
    ...(options.offline ? { hookWaitMs: 125 } : {}),
    ...(options.claude ? { provider: "claude" } : {}),
  }), { mode: 0o600 });

  const run = (mode: "serve" | "attach") => {
    const child = spawn(process.execPath, ["--import", "tsx", runner, mode, "--dir", dir], {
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

  const raw = async (outFrom = 0, inNext = 1) => {
    const child = run("attach");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => {
      const line = await lines.next();
      assert.ok(!line.done, diagnostic || "attach ended");
      return JSON.parse(line.value);
    };
    const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n");
    send({ hello: { outFrom, inNext } });
    const { hello } = await next();
    assert.ok(hello);
    return { child, hello, send, next };
  };

  function link(opts: Partial<Omit<SpriteLinkOptions, "open">> = {}) {
    const attachments: ChildProcessWithoutNullStreams[] = [];
    const states: string[] = [];
    const delivered: OutRecord[] = [];
    const transmitted: HostFrame[] = [];
    let discard = false;
    const client = new SpriteLinkClient({
      outFrom: opts.outFrom ?? 0,
      open() {
        const child = run("attach");
        attachments.push(child);
        const outbound = new Transform({
          transform(chunk, _encoding, callback) {
            const frame = JSON.parse(chunk.toString());
            if (frame.k) transmitted.push(frame);
            callback(null, discard ? undefined : chunk);
          },
        });
        outbound.pipe(child.stdin);
        child.stdin.on("error", () => outbound.destroy());
        return Duplex.from({ writable: outbound, readable: child.stdout });
      },
      async onRecord(record) {
        await opts.onRecord?.(record);
        delivered.push(record);
      },
      onHook: opts.onHook ?? (async () => empty),
      onState(state, error) {
        states.push(state);
        opts.onState?.(state, error);
      },
    });
    clients.push(client);
    const text = () => output(delivered);
    const seen = (part: string) => until(() => text().includes(part), part);
    return { client, attachments, delivered, states, text, seen, transmitted, discard: (value: boolean) => { discard = value; } };
  }

  const service = await serve();
  return { service, serve, kill, records, raw, link, log, token, dir, argv };
}

test("a killed attachment replays the missing PTY bytes exactly once and resumes live output", timeout, async t => {
  const f = await fixture(t);
  const link = f.link();
  await link.seen("ready=initial 93x27");
  link.client.write("burst\n");
  await link.seen("part=2\n");
  await f.kill(link.attachments[0]);
  await link.seen("done\n");
  link.client.write("after\n");
  await link.seen("received=after\n");
  assert.deepEqual(link.states, ["up", "down", "up"]);
  assert.deepEqual(link.text().trim().split("\n"), [
    "ready=initial 93x27", ...Array.from({ length: 50 }, (_, i) => "part=" + i), "done", "received=after",
  ]);
  assert.deepEqual(link.delivered, f.records());
  assert.deepEqual(link.delivered.map(record => record.n), link.delivered.map((_, i) => i + 1));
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
  await link.seen("ready=initial");
  assert.deepEqual(attempts.slice(0, 3), [1, 2, 2]);
  assert.deepEqual(link.delivered, f.records());
});

test("the client retries unacknowledged input and the runner ignores duplicates and gaps", timeout, async t => {
  const f = await fixture(t);
  const link = f.link();
  await link.seen("ready=initial");
  link.client.write("first\n");
  await link.seen("received=first\n");
  link.discard(true);
  link.client.write("second\n");
  await until(() => link.transmitted.length === 2, "unacknowledged input");
  link.discard(false);
  await f.kill(link.attachments[0]);
  link.client.write("third\n");
  await link.seen("received=third\n");
  assert.deepEqual(link.transmitted.filter(frame => frame.n === 2), [input(2, "second"), input(2, "second")]);
  assert.deepEqual(link.text().match(/received=.*/g), ["received=first", "received=second", "received=third"]);
  link.client.close();
  const remote = await f.raw(f.records().length, 3);
  assert.equal(remote.hello.lastApplied, 3);
  remote.send(input(3, "third"));
  remote.send(input(5, "early"));
  remote.send(input(4, "fourth"));
  for (const ack of [3, 3, 4]) assert.deepEqual(await remote.next(), { ack });
  await until(() => output(f.records()).includes("received=fourth"), "ordered input");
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

test("a waiting hook survives reconnect and a provider disconnect aborts host work", timeout, async t => {
  const f = await fixture(t);
  let reply!: () => void;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { reply = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const called: string[] = [];
  let cancelled = false;
  let holding = false;
  let pauseOutput = false;
  const link = f.link({
    async onRecord(record) {
      if (record.k === "o" && pauseOutput) {
        holding = true;
        await blocked;
      }
    },
    async onHook({ path }, signal) {
      called.push(path);
      if (path.endsWith("claude")) {
        await pending;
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
  await f.kill(link.attachments[0]);
  await until(() => link.states.includes("down"), "link down");
  reply();
  await link.seen('[200,"text/plain","once"]');
  assert.deepEqual(called, ["/hook/claude"]);
  assert.deepEqual(link.states, ["up", "down", "up"]);
  link.client.write("post team-report\n");
  await until(() => called.length === 2, "second hook");
  pauseOutput = true;
  link.client.write("hold\n");
  await until(() => holding, "blocked output callback");
  link.client.write("abort\n");
  await until(() => cancelled, "hook cancellation during blocked output");
  release();
  await link.seen("AbortError");
  link.client.write("barrier\n");
  await link.seen("received=barrier");
  assert.equal(link.transmitted.filter(frame => frame.k === "hr").length, 1);
});

test("a lost hook response reuses its sequence and a signal records the terminating signal", timeout, async t => {
  const f = await fixture(t);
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
  link.discard(false);
  await f.kill(link.attachments[0]);
  await link.seen('[204,null,""]');
  link.client.signal("SIGKILL");
  await until(() => link.delivered.at(-1)?.k === "x", "signal exit");
  assert.partialDeepStrictEqual(link.delivered.at(-1), { signal: constants.signals.SIGKILL, lost: false });
  const replies = link.transmitted.filter(frame => frame.k === "hr");
  assert.equal(calls, 1);
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[0], replies[1]);
});

test("relaunch needs an exit and a restarted runner trims a torn line without repeating a relaunch", timeout, async t => {
  const f = await fixture(t);
  const first = f.link();
  await first.seen("ready=initial");
  first.client.resize(108, 32);
  first.client.relaunch([...f.argv.slice(0, 2), "premature"]);
  first.client.write("exit 17\n");
  await until(() => first.delivered.at(-1)?.k === "x", "exit record");
  assert.equal(first.delivered.filter(record => record.k === "started").length, 1);
  assert.partialDeepStrictEqual(first.delivered.at(-1), { k: "x", code: 17, signal: null, lost: false, drain: "skipped", tailComplete: true });
  const resume = [...f.argv.slice(0, 2), "resume"];
  first.client.relaunch(resume);
  await first.seen("ready=resume 108x32");
  first.client.close();
  const before = f.records();
  const bytes = readFileSync(f.log, "utf8");
  await f.kill(f.service);
  appendFileSync(f.log, '{"k":"o","n":');
  await f.serve();
  const remote = await f.raw(before.length, 4);
  assert.deepEqual(remote.hello, { lastApplied: 4, pending: [] });
  const lost = await remote.next();
  assert.partialDeepStrictEqual(lost, { k: "x", n: before.length + 1, code: null, signal: null, lost: true, tailComplete: false, drain: "skipped" });
  const recovered = readFileSync(f.log, "utf8");
  assert.ok(recovered.startsWith(bytes));
  assert.ok(recovered.endsWith("\n"));
  assert.deepEqual(JSON.parse(recovered.slice(bytes.length)), lost);
  remote.send({ k: "relaunch", n: 4, argv: resume });
  assert.deepEqual(await remote.next(), { ack: 4 });
  remote.send(input(5, "barrier"));
  assert.deepEqual(await remote.next(), { ack: 5 });
  assert.deepEqual(f.records(), [...before, lost]);
});

test("a second attachment closes the first and remains the sole command stream", timeout, async t => {
  const f = await fixture(t);
  await until(() => output(f.records()).includes("ready=initial"), "provider startup");
  const first = await f.raw(f.records().length);
  const closed = once(first.child, "exit");
  const second = await f.raw(f.records().length);
  await closed;
  second.send(input(1, "attached"));
  assert.deepEqual(await second.next(), { ack: 1 });
  await until(() => output(f.records()).includes("received=attached"), "second attachment");
  second.child.stdin.end();
  await once(second.child, "exit");
});
