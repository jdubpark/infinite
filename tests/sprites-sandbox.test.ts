import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { bootProvider, providerEvents, watchSandbox } from "../packages/host/src/sprites/runner-account.js";
import { RunnerStore } from "../packages/host/src/sprites/runner-store.js";
import { execute, probe, Sandbox, sandboxMain, type SandboxCommand } from "../packages/host/src/sprites/sandbox.js";
import { parseRuleset, policy, requireFilter } from "../packages/host/src/sprites/sandbox-rules.js";

const account = { uid: 1201, gid: 1202 };
const nft = "/usr/sbin/nft";
const failure = { message: "Sandbox lockdown failed" };
const dial = { family: "ip", table: "s2dial", chain: "output" };
const fly = { family: "ip6", table: "s2fly", chain: "output" };
const nbd = { family: "ip", table: "s2nbd" };
const table = ({ family, table }: { family: string; table: string }) => ({ table: { family, name: table, handle: 1 } });
const nat = { type: "nat", hook: "output", prio: -100, policy: "accept" };
const match = (left: object, op: string, right: unknown) => ({ match: { op, left, right } });
const payload = (protocol: string, field: string) => ({ payload: { protocol, field } });
const meta = (key: string) => ({ meta: { key } });
const tcp = match(meta("l4proto"), "==", "tcp");
const v4 = match(payload("ip", "daddr"), "==", { prefix: { addr: "198.18.0.0", len: 15 } });
const v6 = match(payload("ip6", "daddr"), "==", { prefix: { addr: "fdaa::", len: 16 } });
const nbdMatches = [match(payload("ip", "daddr"), "==", "192.0.2.1"), match(payload("tcp", "dport"), "==", 10809)];
const s2dial = { rule: { ...dial, expr: [v4, tcp, { dnat: { addr: "127.0.0.1", port: 31815 } }] } };
const flyMatches = [
  match(meta("oifname"), "==", "lo"),
  match(payload("ip6", "saddr"), "!=", { prefix: { addr: "fdaa::", len: 16 } }),
  v6, tcp,
];
const s2fly = { rule: { ...fly, expr: [...flyMatches, { dnat: { addr: "::1", port: 53579 } }] } };
const platform = [
  { metainfo: { json_schema_version: 1 } },
  table(dial), { chain: { family: "ip", table: "s2dial", name: "output", ...nat } }, s2dial,
  table(nbd),
  { chain: { ...nbd, name: "output", type: "filter", hook: "output", prio: 0, policy: "accept" } },
  { rule: { ...nbd, chain: "output", expr: [...nbdMatches, match(meta("skuid"), "!=", 0), { drop: null }] } },
  { chain: { ...nbd, name: "forward", type: "filter", hook: "forward", prio: 0, policy: "accept" } },
  { rule: { ...nbd, chain: "forward", expr: [...nbdMatches, { drop: null }] } },
  table(fly), { chain: { family: "ip6", table: "s2fly", name: "output", ...nat } }, s2fly,
];
const own = { family: "inet", table: "infinite" };
const reject = (expression: object) => ({ rule: { ...own, chain: "out", expr: [
  match(meta("skuid"), "==", account.uid), expression, { reject: { type: "icmpx", expr: "port-unreachable" } },
] } });
const installed = [
  table(own), { chain: { ...own, name: "out", type: "filter", hook: "output", prio: 10, policy: "accept" } },
  reject(match({ ct: { key: "ip daddr", dir: "original" } }, "==", v4.match.right)),
  reject(match({ ct: { key: "ip6 daddr", dir: "original" } }, "==", v6.match.right)),
  reject(match(payload("tcp", "dport"), "==", { set: [31815, 53579] })),
];
const listing = (...nftables: unknown[]) => JSON.stringify({ nftables });

test("the platform rules include both TCP destinations, ignore the NBD drops and deduplicate repeated DNATs", () => {
  const duplicate = { rule: { ...s2dial.rule, chain: "prerouting" } };
  const { routes } = parseRuleset(listing(...platform, duplicate, s2fly, ...installed));
  assert.deepEqual(routes, [
    { family: "ip", prefix: "198.18.0.0/15", addr: "127.0.0.1", port: 31815 },
    { family: "ip6", prefix: "fdaa::/16", addr: "::1", port: 53579 },
  ]);
  const extra = { rule: { family: "inet", table: "other", chain: "output", expr: [
    match(payload("ip", "daddr"), "==", { prefix: { addr: "192.0.2.0", len: 24 } }), tcp,
    { dnat: { family: "ip", addr: "127.0.0.1", port: 31815 } },
  ] } };
  const extended = parseRuleset(listing(...platform, extra)).routes;
  assert.equal(extended.length, 3);
  assert.deepEqual(policy(extended, account.uid).ports, [31815, 53579]);
});

test("unknown DNAT shapes in any table, malformed matches and a missing IPv4 dial route fail closed", () => {
  const dest = { addr: "::1", port: 53579 };
  const variant = (...expr: unknown[]) => listing(...platform, { rule: { ...fly, table: "other", expr } });
  for (const text of [
    "", "null", "[]", "{}", '{"nftables":{}}', listing(), listing(s2fly), listing(null, ...platform),
    listing({ rule: { ...s2dial.rule, table: "other" } }), listing({ rule: { ...s2dial.rule, chain: "input" } }),
    listing(...platform, { rule: { ...dial, expr: null } }), listing(...platform, { dnat: dest }),
    listing(...platform, { rule: { ...fly, expr: [{ nested: { dnat: dest } }] } }),
    variant(null), variant(tcp, { dnat: dest }), variant(v6, { dnat: dest }), variant(v4, tcp, { dnat: dest }),
    variant(v6, v6, tcp, { dnat: dest }), variant(v6, match(meta("l4proto"), "==", "udp"), { dnat: dest }),
    variant(match(payload("ip6", "daddr"), "!=", v6.match.right), tcp, { dnat: dest }),
    variant(v6, tcp, { dnat: dest }, { dnat: dest }), variant(...flyMatches, { dnat: dest, accept: null }),
    ...[null, {}, { addr: "::1" }, { port: 81 }, { ...dest, family: "ip" }, { ...dest, addr: "192.0.2.1" },
      { ...dest, addr: { map: "unknown" } }, { ...dest, flags: ["random"] },
      ...[0, -1, 65536, 1.2, "443", { range: [80, 81] }].map(port => ({ ...dest, port })),
    ].map(dnat => variant(...flyMatches, { dnat })),
    ...["fdaa::/16", { set: [] }, { prefix: { addr: "fdaa::%lo", len: 16 } },
      { prefix: { addr: "::1\n", len: 128 } }, { prefix: { addr: "fdaa::", len: 129 } },
      { prefix: { addr: "fdaa::", len: -1 } }, { prefix: { addr: "fdaa::", len: "16" } },
    ].map(right => variant(match(payload("ip6", "daddr"), "==", right), tcp, { dnat: dest })),
  ]) assert.throws(() => parseRuleset(text), failure);
});

function guest() {
  const calls: Parameters<SandboxCommand>[0][] = [];
  const groups: (string | number)[][] = [];
  const state = {
    filter: [] as unknown[], platform: [...platform] as unknown[], now: 100, fail: 0, result: "ok", slow: false,
    socket: { uid: 0, gid: 100, mode: 0o140660, ino: 91, dev: 3, isSocket: () => true },
    failStat: false, failRead: false, failApply: false, install: [...installed] as unknown[],
  };
  const run: SandboxCommand = async command => {
    calls.push(command);
    if (state.fail === calls.length) throw new Error("private diagnostic");
    const [file, ...args] = command.argv;
    if (file === "/usr/bin/id") return args[0] === "-u" ? "1201\n" : "1202\n";
    if (file === "/usr/bin/getent") return "sprite:x:100:\n";
    if (file === "/usr/bin/chown") Object.assign(state.socket, { uid: 0, gid: 100 });
    else if (file === "/usr/bin/chmod") state.socket.mode = 0o140660;
    else if (file === nft && args.join(" ") === "-j list ruleset") {
      if (state.failRead) throw new Error("unavailable");
      if (state.slow && calls.some(call => call.argv[2] === "probe")) state.now += 10_000;
      return listing(...state.platform, ...state.filter);
    } else if (file === nft && args.join(" ") === "-f -") {
      if (state.failApply) throw new Error("unavailable");
      state.filter = [...state.install];
    } else if (file === process.execPath && args[1] === "probe") {
      return state.result;
    } else if (file !== process.execPath || args[0] !== "-e") throw new Error("unexpected command");
    return "";
  };
  const options = {
    run, now: () => state.now, process: { geteuid: () => 0, setgroups: (ids: (number | string)[]) => { groups.push(ids); } },
    stat: async () => {
      if (state.failStat) throw new Error("unavailable");
      return state.socket;
    },
    interfaces: () => ({ eth0: [{
      family: "IPv4" as const, address: "192.0.2.2", internal: false, netmask: "", mac: "", cidr: null,
    }] }),
  };
  const sandbox = new Sandbox(account, options);
  const start = () => sandbox.lockdown(state.now + 10_000);
  return { calls, groups, state, options, sandbox, start };
}

test("lockdown replaces both address families atomically, clears groups and probes all local paths under the agent IDs", async () => {
  const { calls, groups, sandbox, start, state } = guest();
  state.platform.push(s2fly, s2dial);
  await start();
  assert.equal(await sandbox.intact(), true);
  await start();
  assert.deepEqual(groups, [[], []]);
  const transactions = calls.filter(call => call.input);
  assert.equal(transactions.length, 2);
  for (const transaction of transactions) {
    assert.deepEqual(transaction.argv, [nft, "-f", "-"]);
    assert.deepEqual(transaction.input?.trim().split("\n"), [
      "add table inet infinite", "delete table inet infinite", "add table inet infinite",
      "add chain inet infinite out { type filter hook output priority 10; policy accept; }",
      "add rule inet infinite out meta skuid 1201 ct original ip daddr 198.18.0.0/15 reject",
      "add rule inet infinite out meta skuid 1201 ct original ip6 daddr fdaa::/16 reject",
      "add rule inet infinite out meta skuid 1201 tcp dport { 31815, 53579 } reject",
    ]);
  }
  const children = calls.filter(c => c.user);
  assert.deepEqual(children.map(c => c.argv[1] === "-e" ? "kill" : c.argv[2]), ["kill", "probe", "kill", "probe"]);
  assert.match(children[0].argv[2], /process\.kill\(-1, "SIGKILL"\)/);
  assert.ok(calls.indexOf(children[2]) < calls.indexOf(transactions[1]));
  for (const command of children) assert.deepEqual(command.user, account);
  assert.deepEqual(JSON.parse(children[1].argv.at(-1)!), [
    { host: "198.18.0.1", port: 80 }, { host: "fdaa::1", port: 80 },
    ...[31815, 53579].flatMap(port => ["127.0.0.1", "::1", "192.0.2.2"].map(host => ({ host, port }))),
  ]);
  assert.ok(calls.every(({ timeout }) => timeout > 0 && timeout <= 10_000));
  assert.deepEqual(calls.filter(c => c.argv[0].endsWith("chown") || c.argv[0].endsWith("chmod")).slice(0, 2).map(c => c.argv), [
    ["/usr/bin/chown", "root:sprite", "/.sprite/api.sock"], ["/usr/bin/chmod", "0660", "/.sprite/api.sock"],
  ]);
});

test("the first fork command installs and verifies lockdown before starting even a trusted agent helper", async () => {
  const { calls, options } = guest();
  const argv = [String(account.uid), String(account.gid), "fork"];
  await sandboxMain(argv, options);
  const firstAgent = calls.findIndex(call => call.user !== undefined);
  assert.ok(firstAgent > 0);
  assert.ok(calls.slice(0, firstAgent).some(call => call.argv[0].endsWith("chmod")));
  assert.ok(calls.slice(0, firstAgent).some(call => call.input));
  assert.deepEqual(calls[firstAgent - 1].argv, [nft, "-j", "list", "ruleset"]);
  assert.equal(calls[firstAgent].argv[1], "-e");
  for (const fault of [{ failStat: true }, { failApply: true }, { install: [] }]) {
    const failed = guest();
    Object.assign(failed.state, fault);
    await assert.rejects(sandboxMain(argv, failed.options), failure);
    assert.ok(failed.calls.every(call => !call.user));
  }
});

test("a member recheck preserves a live provider and repeats full fork lockdown after a warm or cold boot", async () => {
  const { state, options, start, calls, sandbox } = guest();
  const check = () => sandboxMain([String(account.uid), String(account.gid), "fork"], { ...options, recheck: true });
  await start();
  calls.length = 0;
  await check();
  assert.ok(!calls.some(call => call.input || call.argv[1] === "-e"));
  assert.ok(calls.some(call => call.argv[2] === "probe"));
  assert.equal(await sandbox.intact(), true);
  for (const cold of [false, true]) {
    Object.assign(state.socket, { mode: 0o140666, gid: 0, ino: state.socket.ino + 1 });
    if (cold) state.filter = [];
    calls.length = 0;
    await check();
    const first = calls.findIndex(call => call.user);
    assert.ok(first > 0 && calls.slice(0, first).some(call => call.input));
    assert.equal(calls[first].argv[1], "-e");
    assert.equal(state.socket.mode, 0o140660);
  }
  state.filter = [];
  state.failApply = true;
  calls.length = 0;
  await assert.rejects(check(), failure);
  assert.ok(calls.every(call => !call.user));
});

test("a missing or incorrect installed filter cannot become the watchdog baseline", async () => {
  const encoded = JSON.stringify(installed);
  for (const invalid of [
    "[]", encoded.replace('"prio":10', '"prio":0'), encoded.replace('"right":1201', '"right":0'),
    encoded.replace('"original"', '"reply"'), encoded.replace('"ip6 daddr"', '"ip daddr"'),
    encoded.replace("53579", "53578"), encoded.replace('"reject"', '"accept"'),
  ]) {
    const { calls, state, start, sandbox } = guest();
    state.install = JSON.parse(invalid);
    await assert.rejects(start(), failure);
    assert.equal(await sandbox.intact(), undefined);
    assert.equal(calls.some(call => call.argv[2] === "probe"), false);
    assert.equal(calls.at(-1)?.argv[1], "-e");
  }
});

test("each failed command, deadline overrun or unexpected probe response fails closed and reaps the verified account", async () => {
  const baseline = guest();
  await baseline.start();
  for (let fail = 1; fail <= baseline.calls.length; fail++) {
    const { state, calls, start } = guest();
    state.fail = fail;
    await assert.rejects(start(), failure);
    if (fail > 2) {
      assert.equal(calls.at(-1)?.argv[1], "-e");
      assert.deepEqual(calls.at(-1)?.user, account);
      assert.equal(calls.length, fail + 1);
    } else assert.ok(!calls.some(c => c.user));
  }
  for (const invalid of [{ result: "" }, { result: "ok\n" }, { result: "false" }, { slow: true }, { platform: [s2fly] }]) {
    const { state, start } = guest();
    Object.assign(state, invalid);
    await assert.rejects(start(), failure);
  }
  const { calls, options } = guest();
  for (const id of [0, -1, 1.5, NaN]) {
    await assert.rejects(new Sandbox({ ...account, uid: id }, options).lockdown(1000), failure);
    await assert.rejects(new Sandbox({ ...account, gid: id }, options).lockdown(1000), failure);
  }
  await assert.rejects(new Sandbox(account, options).lockdown(99), failure);
  await assert.rejects(sandboxMain(["1201", "1202"], { ...options, process: { geteuid: () => 1 } }), failure);
  assert.equal(calls.length, 0);
  await assert.rejects(new Sandbox({ ...account, uid: 100 }, options).lockdown(1000), failure);
  assert.ok(!calls.some(c => c.user));
});

test("the probe distinguishes a reachable TCP listener, a wrong account, a writable or missing socket and successful sudo", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-probe-"));
  const file = join(dir, "private");
  writeFileSync(file, "", { mode: 0o400 });
  const server = createServer(connection => connection.destroy());
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoints = [{ host: address.address, port: address.port }];
  const user = { uid: process.geteuid!(), gid: process.getegid!() };
  assert.ok(user.uid && user.gid);
  await assert.rejects(probe(user, endpoints, file, "/bin/false"), failure);
  await new Promise<void>(resolve => server.close(() => resolve()));
  await probe(user, endpoints, file, "/bin/false");
  await assert.rejects(probe({ ...user, gid: user.gid + 1 }, endpoints, file, "/bin/false"), failure);
  await assert.rejects(probe({ ...user, uid: user.uid + 1 }, endpoints, file, "/bin/false"), failure);
  await assert.rejects(probe(user, endpoints, file + ".missing", "/bin/false"), failure);
  await assert.rejects(probe(user, endpoints, file, "/bin/true"), failure);
  await assert.rejects(probe(user, endpoints, file, file + ".missing"), failure);
  chmodSync(file, 0o600);
  await assert.rejects(probe(user, endpoints, file, "/bin/false"), failure);
});

test("sandbox commands run from the filesystem root with an isolated environment", async () => {
  const result = await execute({ argv: [process.execPath, "-e", "console.log(JSON.stringify([process.cwd(),process.env]))"], timeout: 5000 });
  assert.deepEqual(JSON.parse(result), ["/", { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" }]);
});

test("the watchdog detects socket, route and filter drift, including an unreadable ruleset or socket", async () => {
  type State = ReturnType<typeof guest>["state"];
  const changes: ((state: State) => void)[] = [
    s => { s.socket.uid++; }, s => { s.socket.gid++; }, s => { s.socket.ino++; }, s => { s.socket.dev++; },
    s => { s.socket.mode = 0o140666; }, s => { s.socket.isSocket = () => false; },
    s => { s.failStat = true; }, s => { s.failRead = true; },
    s => { s.platform.pop(); }, s => { s.filter = []; }, s => { s.filter.splice(0, 1); }, s => { s.filter.pop(); },
    s => { s.filter[4] = reject(match(payload("tcp", "dport"), "==", { set: [31815] })); },
    s => { s.platform[s.platform.length - 1] = { rule: { ...fly, expr: [...flyMatches, { dnat: { addr: "::1", port: 443 } }] } }; },
    s => { s.platform[s.platform.length - 1] = { rule: { ...fly, expr: [
      match(payload("ip6", "daddr"), "==", { prefix: { addr: "fdaa::", len: 32 } }), tcp, { dnat: { addr: "::1", port: 53579 } },
    ] } }; },
  ];
  for (const change of changes) {
    const { state, start, sandbox } = guest();
    await start();
    state.platform.reverse();
    state.platform.push(s2dial);
    assert.equal(await sandbox.intact(), true);
    state.platform = [...platform];
    change(state);
    assert.equal(await sandbox.intact(), false, change.toString());
  }
});

test("a drift incident kills before repair, logs one failure even if repair fails, and waits for explicit relaunch", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "sprite-watch-"));
  let store = new RunnerStore(dir);
  const { sandbox, state, calls } = guest();
  let starts = 0;
  const spawn = async () => ({ k: "started" as const, pid: ++starts, cols: 80, rows: 25 });
  const events = providerEvents(store);
  const published: string[] = [];
  const start = await bootProvider(store, ["provider"], sandbox, spawn);
  events.bind(record => published.push(record.k));
  let detached = 0;
  const timer = watchSandbox(sandbox, work => work(), () => { detached++; }, events.emit);
  t.after(() => { clearInterval(timer); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const tick = async (ms = 5000) => { t.mock.timers.tick(ms); await nextTurn(); };
  await tick();
  assert.equal(detached, 0);
  state.socket.ino++;
  const at = calls.length;
  await tick(4999);
  assert.equal(detached, 0);
  await tick(1);
  assert.equal(detached, 1);
  assert.equal(calls[at].argv[1], "-e");
  assert.deepEqual(calls[at].user, account);
  assert.equal(await sandbox.intact(), true);
  await tick();
  assert.equal(starts, 1);
  assert.deepEqual(published, ["x"]);
  const retry = async (n: number) => {
    const offset = calls.length;
    assert.equal(await store.accept([{ k: "relaunch", n, argv: ["provider"] }], { start, apply() {} }, () => {}), n);
    assert.equal(calls[offset].argv[1], "-e");
  };
  await retry(1);
  state.failApply = true;
  state.socket.mode = 0o140666;
  const before = calls.length;
  await tick();
  assert.equal(calls[before].argv[1], "-e");
  assert.equal(calls.at(-1)?.argv[1], "-e");
  assert.deepEqual(published, ["x", "x"]);
  await tick();
  assert.equal(starts, 2);
  state.failApply = false;
  await retry(2);
  state.failRead = true;
  await tick();
  assert.equal(starts, 3);
  store.close();
  store = new RunnerStore(dir);
  const records = [...store.after(0)];
  assert.deepEqual(records.map(record => record.k), ["started", "x", "started", "x", "started", "x"]);
  for (const { n, t: _time, ...record } of records) {
    if (n % 2 === 0) assert.deepEqual(record, {
      k: "x", failed: "start", error: "Sandbox changed", code: null, signal: null, lost: false, drain: "skipped", tailComplete: false,
    });
  }
});

test("a slow check never overlaps another tick and timer errors do not escape", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(console, "error", () => {});
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let attempts = 0;
  let repairs = 0;
  const timer = watchSandbox({
    async intact() { attempts++; await blocked; throw new Error(); },
    async lockdown() { repairs++; throw new Error(); },
  }, work => work(), () => {}, () => { throw new Error(); }, 5);
  t.after(() => clearInterval(timer));
  t.mock.timers.tick(5);
  await nextTurn();
  t.mock.timers.tick(15);
  await nextTurn();
  assert.equal(attempts, 1);
  release();
  await nextTurn();
  t.mock.timers.tick(5);
  await nextTurn();
  assert.equal(repairs, 2);
});

test("the ruleset captured from a real Sprite yields both platform routes", () => {
  const text = readFileSync(new URL("./fixtures/sprites-nft-ruleset.json", import.meta.url), "utf8");
  const { routes, filter } = parseRuleset(text);
  assert.deepEqual(routes, [
    { family: "ip", prefix: "198.18.0.0/15", port: 34777, addr: "127.0.0.1" },
    { family: "ip6", prefix: "fdaa::/16", port: 38245, addr: "::1" },
  ]);
  assert.deepEqual(filter, []);
  const rules = policy(routes, account.uid);
  assert.deepEqual([...rules.ports].sort((a, b) => a - b), [34777, 38245]);
  assert.match(rules.input, /ct original ip daddr 198\.18\.0\.0\/15 reject/);
  assert.match(rules.input, /ct original ip6 daddr fdaa::\/16 reject/);
});

test("the lockdown table read back from a real Sprite passes the installed-rule check", () => {
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  const routes = [
    { family: "ip" as const, prefix: "198.18.0.0/15", port: 35959, addr: "127.0.0.1" },
    { family: "ip6" as const, prefix: "fdaa::/16", port: 37403, addr: "::1" },
  ];
  const applied = JSON.parse(fixture("sprites-nft-lockdown.json")).nftables.filter((item: object) => !("metainfo" in item));
  assert.doesNotThrow(() => requireFilter(applied, policy(routes, 1002)));
  assert.throws(() => requireFilter(applied, policy(routes, 1003)), failure);
  assert.throws(() => requireFilter(applied, policy([routes[0], { ...routes[1], port: 37404 }], 1002)), failure);
  const swapped = JSON.parse(fixture("sprites-nft-lockdown.json").replace('"ip6 daddr"', '"ip daddr"')).nftables
    .filter((item: object) => !("metainfo" in item));
  assert.throws(() => requireFilter(swapped, policy(routes, 1002)), failure);
});
