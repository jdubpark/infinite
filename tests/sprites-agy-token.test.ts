import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspect } from "node:util";
import { AgyTokenRefresher } from "../packages/host/src/sprites/provider-tokens.js";

const helper = resolve("deploy/ubuntu/agy-access-token.sh");
const legacy = "antigravity-oauth-token", unified = "antigravity-oauth-token-unified";
const refreshToken = "refresh-token-private-value";
const freshLine = `{"access_token":"fresh-access-token","expiry":"2099-01-02T03:34:56Z"}\n`;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "inf-agy-token-"));
  roots.push(root);
  return root;
}

const fakeAgy = `
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, ...args] = process.argv.slice(2);
const home = process.env.HOME;
appendFileSync(join(root, "runs.jsonl"), JSON.stringify({ args, home, mode: statSync(home).mode & 0o777 }) + "\\n");
if (args.join(" ") !== "login --status") process.exit(2);
process.stdout.write("Signed in as owner@example.com\\n");
const file = join(home, ".gemini", "antigravity-cli", "${legacy}");
let login;
try { login = JSON.parse(readFileSync(file, "utf8")); } catch { process.exit(1); }
process.stderr.write("keyringAuth: loaded token " + JSON.stringify(login.token) + "\\n");
const mode = readFileSync(join(root, "mode"), "utf8");
if (mode === "revoked") process.exit(1);
if (mode === "refresh" && Date.parse(login.token.expiry) < Date.now())
  writeFileSync(file, JSON.stringify({ ...login, token: { ...login.token, access_token: "fresh-access-token", expiry: "2099-01-02T12:34:56.123456789+09:00" } }));
`;

function login(token: Record<string, string> = { refresh_token: refreshToken }) {
  const expiry = new Date(Date.now() + 50 * 60_000).toISOString();
  return { token: { access_token: "old-access-token", token_type: "Bearer", expiry, ...token }, auth_method: "consumer", unified: true, id_token_email: "owner@example.com", tier_display_name: "Example" };
}

function agentHome(mode: string, logins: Record<string, unknown> = { [legacy]: login() }) {
  const root = scratch(), home = join(root, "home"), temp = join(root, "tmp"), cli = join(home, ".gemini", "antigravity-cli");
  mkdirSync(cli, { recursive: true });
  mkdirSync(temp);
  for (const [name, value] of Object.entries(logins)) writeFileSync(join(cli, name), JSON.stringify(value));
  writeFileSync(join(root, "fake-agy.mjs"), fakeAgy);
  writeFileSync(join(root, "agy"), `#!/bin/sh\nexec '${process.execPath}' '${join(root, "fake-agy.mjs")}' '${root}' "$@"\n`);
  chmodSync(join(root, "agy"), 0o755);
  writeFileSync(join(root, "mode"), mode);
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: temp, INFINITE_AGY_BIN: join(root, "agy") };
  const saved = () => Object.fromEntries(readdirSync(cli).map(name => [name, readFileSync(join(cli, name), "utf8")]));
  const runs = (): Array<{ args: string[]; home: string; mode: number }> => existsSync(join(root, "runs.jsonl"))
    ? readFileSync(join(root, "runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { root, temp, env, saved, runs, setMode: (next: string) => writeFileSync(join(root, "mode"), next) };
}

function copies(temp: string) {
  const root = join(temp, `infinite-agy-token-${process.getuid?.() ?? 0}`);
  return existsSync(root) ? readdirSync(root).sort() : [];
}

function runHelper(env: Record<string, string>, args: string[] = []) {
  return spawnSync("/bin/sh", [helper, ...args], { env, encoding: "utf8" });
}

test("the helper refreshes a private copy of the agy login and prints only the new access token", () => {
  for (const name of [legacy, unified]) {
    const agent = agentHome("refresh", { [name]: login() });
    const before = agent.saved();
    const run = runHelper(agent.env);
    assert.equal(run.status, 0, `${name}: ${run.stderr}`);
    assert.equal(run.stdout, freshLine, name);
    assert.equal(run.stderr, "", name);
    assert.deepEqual(agent.saved(), before, name);
    const [seen, ...rest] = agent.runs();
    assert.deepEqual(rest, [], name);
    assert.deepEqual(seen.args, ["login", "--status"], name);
    assert.equal(seen.mode, 0o700, name);
    assert.ok(seen.home.startsWith(`${agent.temp}/`), name);
    assert.deepEqual(copies(agent.temp), [], name);
  }
});

test("the helper removes only abandoned copies with its exact names, and keeps locked, recent and unrelated ones", async () => {
  const agent = agentHome("refresh");
  const root = join(agent.temp, `infinite-agy-token-${process.getuid?.() ?? 0}`);
  mkdirSync(root, { mode: 0o700 });
  const old = new Date(Date.now() - 10 * 60_000);
  const make = (name: string, lock: boolean) => {
    const directory = join(root, name);
    mkdirSync(join(directory, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(directory, ".gemini", "antigravity-cli", legacy), JSON.stringify(login()));
    if (lock) writeFileSync(`${directory}.lock`, "");
    return directory;
  };
  const abandoned = make("agy-token.abandon1", true), unlocked = make("agy-token.unlockd1", false), held = make("agy-token.heldlck1", true);
  make("agy-token.recent01", false);
  const unrelated = make("agy-token.backup-copy", false);
  for (const directory of [abandoned, unlocked, held, unrelated]) utimesSync(directory, old, old);
  writeFileSync(join(root, "agy-token.orphan01.lock"), "");
  const holder = spawn("flock", [`${held}.lock`, "sleep", "30"], { stdio: "ignore" });
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    const run = runHelper(agent.env);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(copies(agent.temp), ["agy-token.backup-copy", "agy-token.heldlck1", "agy-token.heldlck1.lock", "agy-token.recent01"]);
  } finally {
    holder.kill("SIGKILL");
  }
});

test("the helper exits 3 for a missing or refused login and 4 for other failures, leaving no copy behind", () => {
  const cases = [
    { name: "refused refresh", mode: "revoked", status: 3, ran: true },
    { name: "no saved login", mode: "refresh", logins: {}, status: 3, ran: false },
    { name: "login without a refresh token", mode: "refresh", logins: { [legacy]: login({ refresh_token: "" }) }, status: 3, ran: false },
    { name: "agy saved no new token", mode: "unchanged", status: 4, ran: true },
    { name: "an argument", mode: "refresh", args: ["x"], status: 4, ran: false },
  ];
  for (const item of cases) {
    const agent = agentHome(item.mode, item.logins);
    const before = agent.saved();
    const run = runHelper(agent.env, item.args);
    assert.equal(run.status, item.status, `${item.name}: ${run.stderr}`);
    assert.equal(run.stdout, "", item.name);
    assert.equal(run.stderr.includes(refreshToken), false, item.name);
    assert.deepEqual(agent.saved(), before, item.name);
    assert.equal(agent.runs().length, item.ran ? 1 : 0, item.name);
    assert.deepEqual(copies(agent.temp), [], item.name);
  }
});

function recorder(fail?: (token: string) => Error) {
  const pushes: Array<[string, string]> = [];
  const api = {
    async setConnectorToken(connectorId: string, accessToken: string) {
      if (fail) throw fail(accessToken);
      pushes.push([connectorId, accessToken]);
    },
  };
  return { pushes, api };
}

test("the refresher pushes the helper's token to every connector and reports a refused login as sign-in", async () => {
  const agent = agentHome("refresh");
  const { pushes, api } = recorder();
  const command = ["/usr/bin/env", ...Object.entries(agent.env).map(([key, value]) => `${key}=${value}`), "/bin/sh", helper];
  const refresher = new AgyTokenRefresher({ command, api, connectorIds: ["cloudcode-connector", "userinfo-connector"] });
  try {
    await refresher.refresh();
    assert.deepEqual(pushes, [["cloudcode-connector", "fresh-access-token"], ["userinfo-connector", "fresh-access-token"]]);
    assert.equal(refresher.ready(), true);
    assert.deepEqual(refresher.alerts(), []);
    agent.setMode("revoked");
    await assert.rejects(refresher.refresh(), { failure: "sign-in" });
    assert.equal(refresher.failing(), true);
    assert.deepEqual(refresher.alerts(), []);
    await assert.rejects(refresher.refresh(), { failure: "sign-in" });
    await assert.rejects(refresher.refresh(), { failure: "sign-in" });
    assert.deepEqual(refresher.alerts().map(alert => alert.cause), ["sign-in"]);
    assert.deepEqual(copies(agent.temp), []);
  } finally {
    await refresher.close();
  }
});

function fakeHelper() {
  const root = scratch();
  const command = ["/bin/sh", "-c", 'echo >> "$1/calls"; cat "$1/out"; exit "$(cat "$1/code")"', "sh", root];
  const respond = (out: string, code = 0) => {
    writeFileSync(join(root, "out"), out);
    writeFileSync(join(root, "code"), String(code));
  };
  const calls = () => existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").length : 0;
  return { command, respond, calls };
}

test("the refresher refreshes before expiry, backs off on failure, and alerts once per failing streak", async () => {
  const minute = 60_000;
  let now = Date.parse("2026-12-13T00:00:00Z");
  const helperFake = fakeHelper();
  const token = (accessToken: string) => {
    const expiresAt = now + 60 * minute;
    helperFake.respond(`${JSON.stringify({ access_token: accessToken, expiry: new Date(expiresAt).toISOString() })}\n`);
    return expiresAt;
  };
  const { pushes, api } = recorder();
  const refresher = new AgyTokenRefresher({ command: helperFake.command, api, connectorIds: ["cloudcode-connector", "userinfo-connector"], now: () => now });
  const tick = async (minutes: number) => { now += minutes * minute; await refresher.refreshIfDue(); };

  token("token-1");
  await tick(0);
  assert.deepEqual(pushes, [["cloudcode-connector", "token-1"], ["userinfo-connector", "token-1"]]);
  assert.equal(refresher.ready(), true);
  await tick(39);
  assert.equal(helperFake.calls(), 1);

  const token2Expiry = token("token-2");
  await tick(2);
  assert.deepEqual(pushes.slice(2), [["cloudcode-connector", "token-2"], ["userinfo-connector", "token-2"]]);

  helperFake.respond("", 3);
  now = token2Expiry - 19 * minute;
  await tick(0);
  assert.equal(refresher.ready(), true);
  assert.deepEqual(refresher.alerts(), []);
  const firstFailure = new Date(now).toISOString();
  await tick(1);
  await tick(1);
  assert.deepEqual(refresher.alerts(), []);
  await tick(1);
  assert.equal(helperFake.calls(), 2 + 3);
  assert.deepEqual(refresher.alerts().map(alert => [alert.cause, alert.since]), [["sign-in", firstFailure]]);
  assert.deepEqual(refresher.alerts(), []);
  now = token2Expiry;
  assert.equal(refresher.ready(), false);

  token("token-3");
  await tick(4);
  assert.deepEqual(pushes.slice(4), [["cloudcode-connector", "token-3"], ["userinfo-connector", "token-3"]]);
  assert.equal(refresher.ready(), true);
  assert.deepEqual(refresher.alerts(), []);

  helperFake.respond("", 4);
  await tick(45);
  assert.equal(refresher.ready(), true);
  assert.deepEqual(refresher.alerts(), []);
  await tick(16);
  assert.equal(refresher.ready(), false);
  assert.deepEqual(refresher.alerts().map(alert => alert.cause), ["refresh"]);
  assert.equal(refresher.failing(), true);
});

test("the refresher alerts as soon as the token expires during a failing streak, without waiting for a check or a retry", async () => {
  const minute = 60_000;
  let now = Date.parse("2026-12-13T00:00:00Z");
  const helperFake = fakeHelper();
  const expiresAt = now + 60 * minute;
  helperFake.respond(`${JSON.stringify({ access_token: "token-1", expiry: new Date(expiresAt).toISOString() })}\n`);
  const { api } = recorder();
  const refresher = new AgyTokenRefresher({ command: helperFake.command, api, connectorIds: ["cloudcode-connector", "userinfo-connector"], now: () => now });
  await refresher.refreshIfDue();
  helperFake.respond("", 4);
  now = expiresAt - 30_000;
  const firstFailure = new Date(now).toISOString();
  await refresher.refreshIfDue();
  assert.equal(helperFake.calls(), 2);
  assert.deepEqual(refresher.alerts(), []);
  now = expiresAt + 1_000;
  assert.deepEqual(refresher.alerts().map(alert => [alert.cause, alert.since]), [["refresh", firstFailure]]);
  await refresher.refreshIfDue();
  assert.equal(helperFake.calls(), 2);
  assert.deepEqual(refresher.alerts(), []);
  await refresher.close();
});

test("closing the refresher stops a running helper and publishes nothing", async () => {
  const { pushes, api } = recorder();
  const refresher = new AgyTokenRefresher({ command: ["/bin/sh", "-c", "exec sleep 30"], api, connectorIds: ["cloudcode-connector", "userinfo-connector"] });
  const started = Date.now();
  const running = refresher.refresh();
  await new Promise(resolve => setTimeout(resolve, 200));
  await refresher.close();
  await assert.rejects(running);
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual(pushes, []);
  assert.equal(refresher.ready(), false);
  assert.deepEqual(refresher.alerts(), []);
});

test("closing the refresher kills a helper that ignores SIGTERM within a bounded wait", async () => {
  const { pushes, api } = recorder();
  const refresher = new AgyTokenRefresher({ command: ["/bin/sh", "-c", "trap '' TERM; exec sleep 60"], api, connectorIds: ["cloudcode-connector", "userinfo-connector"] });
  const running = refresher.refresh();
  await new Promise(resolve => setTimeout(resolve, 200));
  const started = Date.now();
  await refresher.close();
  assert.ok(Date.now() - started < 9_000);
  await assert.rejects(running);
  assert.deepEqual(pushes, []);
});

test("an outstanding connector update delays close and leaves the refresher not ready", async () => {
  const helperFake = fakeHelper();
  helperFake.respond(`${JSON.stringify({ access_token: "token-1", expiry: new Date(Date.now() + 60 * 60_000).toISOString() })}\n`);
  const releases: Array<() => void> = [];
  const api = { setConnectorToken: () => new Promise<void>(resolve => { releases.push(resolve); }) };
  const refresher = new AgyTokenRefresher({ command: helperFake.command, api, connectorIds: ["cloudcode-connector", "userinfo-connector"] });
  const running = refresher.refresh();
  while (releases.length < 2) await new Promise(resolve => setTimeout(resolve, 20));
  let closed = false;
  const closing = refresher.close().then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(closed, false);
  for (const release of releases) release();
  await closing;
  await running.catch(() => undefined);
  assert.equal(refresher.ready(), false);
  assert.deepEqual(refresher.alerts(), []);
});

test("no refresher error carries the access token", async () => {
  const secret = "access-token-private-value";
  const expiry = new Date(Date.now() + 60 * 60_000).toISOString();
  const outputs = [
    { out: `${JSON.stringify({ access_token: secret, expiry, refresh_token: refreshToken })}\n` },
    { out: `${JSON.stringify({ access_token: secret, expiry: "soon" })}\n` },
    { out: `access_token=${secret}\n` },
    { out: `${JSON.stringify({ access_token: secret, expiry: "2000-01-01T00:00:00Z" })}\n` },
    { out: `${JSON.stringify({ access_token: secret, expiry })}\n`, code: 4 },
    { out: `${JSON.stringify({ access_token: secret, expiry })}\n`, fail: (token: string) => new Error(`connector rejected ${token}`) },
  ];
  for (const [index, output] of outputs.entries()) {
    const helperFake = fakeHelper();
    helperFake.respond(output.out, output.code);
    const { pushes, api } = recorder(output.fail);
    const refresher = new AgyTokenRefresher({ command: helperFake.command, api, connectorIds: ["cloudcode-connector", "userinfo-connector"] });
    await assert.rejects(refresher.refresh(), (error: unknown) => {
      assert.ok(error instanceof Error, String(index));
      assert.equal(inspect(error, { depth: 5 }).includes(secret), false, inspect(error));
      assert.equal(inspect(error, { depth: 5 }).includes(refreshToken), false, inspect(error));
      return true;
    });
    assert.deepEqual(pushes, [], String(index));
    assert.equal(refresher.ready(), false, String(index));
    assert.deepEqual(refresher.alerts().map(alert => alert.cause), ["refresh"], String(index));
  }
});
