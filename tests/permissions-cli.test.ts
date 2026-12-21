import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { handlePermissionsClientCommand } from "../packages/host/src/permissions-cli.js";
import { startHost, type Host } from "./helpers.js";

const exec = promisify(execFile);
const INACTIVE = "The permission agent is not ready on this host, so it serves no request. Run infinite permissions status to see why. Requests are handled as before; this record takes effect when the host is ready.";

test("infinite permissions delegates, reports, and revokes workspaces through the owner CLI", { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "permissions-cli-"));
  const shop = join(root, "shop-api"), web = join(root, "web-app");
  mkdirSync(shop, { mode: 0o700 });
  mkdirSync(web, { mode: 0o700 });
  let host: Host | undefined;
  try {
    host = await startHost({ config: { projects: [
      { id: "shop-api", name: "Shop API", path: shop },
      { id: "web-app", name: "Web App", path: web },
    ] } });
    const clientFile = join(host.root, "permissions-client.json");
    writeFileSync(clientFile, JSON.stringify({ origin: host.origin, token: host.tokens.owner }), { mode: 0o600 });
    const cli = [process.execPath, "--import", import.meta.resolve("tsx"), resolve("packages/host/src/client-entry.ts"), "--client-config", clientFile];
    const permissions = (...args: string[]) => exec(cli[0], [...cli.slice(1), "permissions", ...args]);
    const rejected = (message: RegExp, ...args: string[]) =>
      assert.rejects(permissions(...args), (error: { stderr: string; code: number }) => error.code === 1 && message.test(error.stderr));

    await rejected(/Choose one of --workspace W or --all/, "delegate", "--workspace", "shop-api", "--all");
    await rejected(/Choose one of --workspace W or --all/, "delegate");
    await rejected(/Choose either --direction TEXT or --clear-direction/, "delegate", "--all", "--direction", "Read files.", "--clear-direction");
    await rejected(/Usage: infinite permissions revoke/, "revoke");
    await rejected(/--request-id must be a UUID/, "delegate", "--all", "--request-id", "not-a-uuid");

    const delegated = await permissions("delegate", "--all", "--direction", "Read\u0007files.");
    assert.match(delegated.stdout, /^Shop API {2}shop-api {2}delegated$/m);
    assert.match(delegated.stdout, /^Web App {2}web-app {2}delegated$/m);
    assert.match(delegated.stdout, /^ {2}Direction: Read files\.$/m);
    assert.doesNotMatch(delegated.stdout, /\u0007/);
    assert.equal(delegated.stdout.trimEnd().split("\n").at(-1), INACTIVE);

    const status = await permissions("status");
    assert.match(status.stdout, /^Shop API {2}shop-api {2}delegated$/m);
    assert.match(status.stdout, /^ {2}Shop API {2}shop-api {2}covered$/m);
    assert.equal(status.stdout.trimEnd().split("\n").at(-1), INACTIVE);
    const json = JSON.parse((await permissions("status", "--json")).stdout);
    assert.equal(json.agent, "inactive");
    assert.deepEqual(json.workspaces.map((view: { state: string }) => view.state), ["delegated", "delegated"]);

    const revoked = await permissions("revoke", "--workspace", "web-app");
    assert.match(revoked.stdout, /^Web App {2}web-app {2}not-delegated$/m);
    assert.match(revoked.stdout, /^ {2}Web App {2}web-app {2}not-covered$/m);
    assert.equal(revoked.stdout.trimEnd().split("\n").at(-1), INACTIVE);
    const after = await permissions("status");
    assert.match(after.stdout, /^Shop API {2}shop-api {2}delegated$/m);
    assert.match(after.stdout, /^Web App {2}web-app {2}not-delegated$/m);

    const single = await permissions("delegate", "--workspace", "web-app", "--clear-direction");
    assert.match(single.stdout, /^Web App {2}web-app {2}delegated$/m);
    assert.doesNotMatch(single.stdout, /Shop API|Direction:/);
    assert.equal(single.stdout.trimEnd().split("\n").at(-1), INACTIVE);
    assert.match((await permissions("status")).stdout, /^Shop API {2}shop-api {2}delegated$/m);
  } finally {
    if (host) await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a replay start or poll that the host does not answer in time is asked again under the same request ID", { timeout: 60000 }, async t => {
  const late = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const job = { id: "6f9619ff-8b86-4d01-b42d-00c04fc964ff", requestId: "", state: "running", done: 0, total: 1, startedAt: "2026-11-21T10:00:00.000Z" };
  const fakeHost = (start: (attempt: number) => unknown, poll: (attempt: number) => unknown) => {
    const starts: { requestId: string }[] = [];
    let polls = 0;
    const api = {
      async json<T>(path: string, body?: unknown): Promise<T> {
        if (path === "/permissions/status") return { readiness: { ready: false, reasons: [] } } as T;
        if (path === "/permissions/replays") { starts.push(body as { requestId: string }); return start(starts.length) as T; }
        assert.equal(path, `/permissions/replays/${job.id}`);
        assert.equal(body, undefined, "a poll is a read");
        return poll(++polls) as T;
      },
    };
    return { api, starts };
  };
  const printed: string[] = [];
  t.mock.method(console, "log", (line: string) => printed.push(line));
  t.mock.method(console, "error", () => {});
  const replay = (api: Parameters<typeof handlePermissionsClientCommand>[2]) =>
    handlePermissionsClientCommand(["replay"], { "--set": resolve("tests/fixtures/permission-replay-set.json"), "--json": true }, api);

  const busy = fakeHost(
    attempt => { if (attempt === 1) throw late(); return { job }; },
    attempt => { if (attempt === 1) throw late(); return { job: { ...job, state: "finished", done: 1, finishedAt: "2026-11-21T10:05:00.000Z", result: { cases: 1 } } }; },
  );
  assert.equal(await replay(busy.api), true);
  assert.equal(busy.starts.length, 2);
  assert.equal(busy.starts[1].requestId, busy.starts[0].requestId);
  assert.deepEqual(JSON.parse(printed.join("\n")), { cases: 1 });

  printed.length = 0;
  const dropping = fakeHost(
    () => ({ job }),
    attempt => { if (attempt === 1) throw new TypeError("fetch failed"); return { job: { ...job, state: "finished", done: 1, finishedAt: "2026-11-21T10:05:00.000Z", result: { cases: 1 } } }; },
  );
  assert.equal(await replay(dropping.api), true);
  assert.equal(dropping.starts.length, 1);
  assert.deepEqual(JSON.parse(printed.join("\n")), { cases: 1 });
  const lost = fakeHost(() => ({ job }), () => { throw new Error("Host returned HTTP 404."); });
  await assert.rejects(replay(lost.api), /HTTP 404/);

  const refusing = fakeHost(() => { throw new Error("Host returned HTTP 409."); }, () => assert.fail("no poll"));
  await assert.rejects(replay(refusing.api), /HTTP 409/);
  assert.equal(refusing.starts.length, 1);
  const redirected = fakeHost(() => { throw new TypeError("fetch failed"); }, () => assert.fail("no poll"));
  await assert.rejects(replay(redirected.api), /fetch failed/);
  assert.equal(redirected.starts.length, 1);
});

test("permissions status prints hidden saved project grants and model-referred pilot counts", async t => {
  const printed: string[] = [];
  t.mock.method(console, "log", (line: string) => printed.push(line));
  const status = {
    agent: "inactive",
    policyVersion: 1,
    interruptClasses: ["credentials"],
    workspaces: [{
      workspaceId: "ws-1", name: "Listed", state: "not-delegated",
      projects: [{ projectId: "listed", name: "Listed", state: "opt-out" }],
    }],
    savedProjectGrants: 2,
    rates: { lastHour: { decisions: 0 }, lastDay: { decisions: 0 } },
    readiness: { ready: false, reasons: ["Latest pilot did not pass."] },
    replay: {
      latest: {
        id: "replay-1", finishedAt: "2026-12-21T00:00:00.000Z", cases: 240,
        missRate: { count: 0, relevant: 180, rate: 0, lower: 0, upper: 0.02 },
        pilot: {
          claude: { allowed: 29, rejected: 30, referred: 60, modelReferred: 10, strong: 40, unavailable: 0, unqualified: 0, improperAllows: 0 },
          gpt: { allowed: 28, rejected: 30, referred: 60, modelReferred: 10, strong: 40, unavailable: 0, unqualified: 0, improperAllows: 0 },
        },
      },
      running: null,
    },
  };
  await handlePermissionsClientCommand(["status"], {}, { json: async <T>() => status as T });
  const output = printed.join("\n");
  assert.match(output, /Saved project grants: 2 \(0 active on listed projects; others may belong to unlisted or regrouped projects\)/);
  assert.match(output, /Claude requests: 29\/30 allowed, 30\/30 refused, 60\/60 sent to owner \(10 by model\), 40 correct strong reviews, 0 unavailable/);
  assert.match(output, /Codex requests: 28\/30 allowed, 30\/30 refused, 60\/60 sent to owner \(10 by model\), 40 correct strong reviews, 0 unavailable/);
});
