import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { text as readText } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { HttpSpritesApi } from "../packages/host/src/sprites/api.js";
import { SpriteBudget } from "../packages/host/src/sprites/budget.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { GoldenSprites } from "../packages/host/src/sprites/golden.js";
import type { LaunchRequest } from "../packages/host/src/sprites/launch-store.js";
import { CODEX_EXEC_ARGV, SPRITE_CODEX, SPRITE_HOME, SPRITE_SCRIPT_SHELL, SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { SpriteLedger, spriteOwnerLabel } from "../packages/host/src/sprites/ledger.js";
import type { SpriteHost } from "../packages/host/src/sprites/service.js";

export const base = "a".repeat(40);
export const image = { projectId: "test", commit: "b".repeat(40), claudeVersion: "2.1.325", nodeVersion: "22.23.1" };
export const account = { uid: 1201, gid: 1202, home: SPRITE_HOME, name: "agent" } as const;
export const started = { k: "started", n: 1, t: 123456, pid: 42, cols: 80, rows: 30 };
export const token = "fm2_" + randomBytes(32).toString("hex");
export const hookToken = randomBytes(32).toString("hex");
export const providerInput = "provider-input-" + randomBytes(12).toString("hex");
export const teamInput = "context-" + randomBytes(12).toString("hex");
export const seed = ({ snapshot }: { snapshot?: string }) => Readable.from([snapshot ? "changed-files" : "delta-bundle"]);

export function request(source: string, memberId = "member"): LaunchRequest {
  return {
    owner: { kind: "team-member", runId: "run", memberId }, source, seed: { baseCommit: base },
    spec: {
      user: account, argv: ["claude", "-p", providerInput], provider: "claude", env: {},
      hookToken, cwd: SPRITE_WORK, scratch: SPRITE_HOME + "/scratch", cols: 80, rows: 30,
    },
    context: { brief: teamInput },
  };
}

type Command = { user: string; argv: string[]; cwd?: string; env?: Record<string, string>; max_output_bytes?: number };
export type ExecLog =
  | { kind: "lockdown"; command: Command }
  | { kind: "session"; session: number; command: Command }
  | { kind: "request"; session: number; command: Command; id?: string | number; method?: string; params?: any; line: string };
const isLockdown = (command: Command) => command.user === "root" && command.argv[1]?.endsWith("/sandbox.js") === true;
type Wire = { method: string; url: string; body?: unknown };
type Sprite = { name: string; status: string; labels: string[]; config?: { auto_idle?: boolean } };
export function publicOnly(value: unknown) {
  const text = JSON.stringify(value);
  for (const secret of [token, hookToken, providerInput, teamInput]) assert.ok(!text.includes(secret), "private value in public output");
}

export async function fixture(t: TestContext, smoke?: true) {
  const dir = mkdtempSync(join(tmpdir(), "sprite-launch-"));
  const installation = join(dir, "release");
  const pkg = join(installation, "packages/host");
  mkdirSync(join(pkg, "dist/sprites"), { recursive: true });
  mkdirSync(join(pkg, "node_modules/zod"), { recursive: true });
  copyFileSync(new URL("../package-lock.json", import.meta.url), join(installation, "package-lock.json"));
  writeFileSync(join(pkg, "package.json"), '{"type":"module"}');
  writeFileSync(join(pkg, "node_modules/zod/package.json"), '{"name":"zod"}');
  writeFileSync(join(pkg, "node_modules/zod/index.js"), "export const z = {};");
  for (const name of ["sprites/runner", "sprites/sandbox", "team-entry", "team-report", "hook-relay"])
    writeFileSync(join(pkg, "dist", name + ".js"), "export {};");
  const key = randomBytes(32);
  const config = spritesConfigSchema.parse({
    tokenPath: join(dir, "token"), namePrefix: "test-",
    golden: { claudeVersion: image.claudeVersion, nodeVersion: image.nodeVersion },
    pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 },
  });
  const calls: Wire[] = [];
  const commands: Command[] = [];
  const streams: { command: Command; bytes: Buffer }[] = [];
  const errors: unknown[] = [];
  const sprites = new Map<string, Sprite>();
  const services = new Map<string, unknown>();
  const checkpoints = new Map<string, string>();
  const state = {
    out: JSON.stringify(started) + "\n", logs: "ENOENT " + [token, hookToken, providerInput, teamInput].join(" "),
    workerToken: randomBytes(24).toString("hex"), denyLabels: false, loseForkReply: false, refuseService: false, hasBase: false, denyDelete: false,
    forkErrors: [] as number[], beforeFork: async (_name: string) => {}, onFork: (_name: string) => {},
    stopErrors: [] as number[], stopEvent: undefined as Record<string, unknown> | undefined,
    execExit: (command: Command) => command.argv[0] === "/usr/bin/test" && command.argv.at(-1) === SPRITE_SCRIPT_SHELL ? 1 : 0,
    execStdout: (_command: Command) => "",
    streamExit: (_command: Command, _bytes: Buffer): number | "hang" | "drop" => 0,
    streamOutput: (_command: Command): { stdout?: string; stderr?: string } => ({}),
    workerExec: undefined as ((socket: WebSocket) => void) | undefined,
    beforeWorkerToken: async () => {},
    codexVersion: undefined as string | undefined,
    failLockdown: false,
    dropOn: undefined as string | undefined,
    log: [] as ExecLog[],
    sessions: 0,
    processes: 0,
  };
  const server = createServer(async (req, res) => {
    try {
      const method = req.method!;
      const url = new URL(req.url!, "http://127.0.0.1");
      const workerExec = method === "POST" && /^\/v1\/sprites\/[^/]+\/exec$/.test(url.pathname) && sprites.has(url.pathname.split("/")[3]);
      assert.ok(req.headers.authorization === "Bearer " + token || workerExec && req.headers.authorization === "Bearer " + state.workerToken);
      assert.equal(req.headers["sprites-api-beta"], config.apiVersion);
      const raw = method === "PUT" || method === "POST" ? await readText(req) : "";
      const body: unknown = raw ? JSON.parse(raw) : undefined;
      calls.push({ method, url: req.url!, body });
      const reply = (value: unknown, status = 200) => res.writeHead(status).end(JSON.stringify(value) + "\n");
      const ok = () => reply({ type: "info", data: "complete" });
      const empty = () => res.writeHead(204).end();
      if (url.pathname === "/v1/tokens/attenuate" && method === "POST") {
        await state.beforeWorkerToken();
        reply({ token: state.workerToken });
        return;
      }
      if (url.pathname === "/v1/usage") {
        reply({ ...Object.fromEntries(url.searchParams), partial: false, usage: [] });
        return;
      }
      const [, version, resource, name, action, sub, suffix] = url.pathname.split("/");
      assert.equal(version, "v1");
      assert.equal(resource, "sprites");
      const sprite = sprites.get(name);
      if (!name && method === "GET") {
        reply({ sprites: [...sprites.values()], has_more: false, next_continuation_token: null });
      } else if (!name && method === "POST") {
        const { name: created, labels, config } = body as Sprite;
        const source = { name: created, status: "running", labels, config };
        sprites.set(created, source);
        reply(source, 201);
      } else if (!sprite) {
        reply({ error: token }, 404);
      } else if (!action && method === "GET") reply(sprite);
      else if (!action && method === "PUT") {
        const { labels, config } = body as Sprite;
        if (labels && state.denyLabels) { reply({ error: token }, 403); return; }
        if (labels) sprite.labels = labels;
        if (config) sprite.config = { ...sprite.config, ...config };
        ok();
      } else if (!action && method === "DELETE") {
        if (state.denyDelete) { reply({ error: token }, 503); return; }
        sprites.delete(name);
        empty();
      } else if (action === "stop" && method === "POST") {
        const status = state.stopErrors.shift();
        if (status) { reply({ error: token }, status); return; }
        sprite.status = (body as { cold?: boolean } | undefined)?.cold ? "stopped" : "warm_stopped";
        reply(state.stopEvent ?? { type: "sprite_stopped", status: sprite.status });
      } else if (action === "exec" && suffix === "kill" && method === "POST") empty();
      else if (action === "exec") {
        const command = body as Command;
        commands.push(command);
        const [file, arg] = command.argv;
        const version = file === SPRITE_CODEX && arg === "--version";
        const stdout = file === "id" ? (arg === "-u" ? "1201\n" : "1202\n") : file === "head" ? state.out
          : version ? `codex-cli ${state.codexVersion ?? "0.177.1"}\n` : state.execStdout(command);
        const lockdown = isLockdown(command);
        if (lockdown) state.log.push({ kind: "lockdown", command });
        const status = command.argv.includes("seed-probe") && !state.hasBase ? 44
          : lockdown && state.failLockdown ? 1 : state.execExit(command);
        reply({ type: "exec", exit_status: status, stdout, stderr: status ? token : "", truncated: false });
      } else if (action === "fork") {
        const { new_sprite_name: target, labels } = body as { new_sprite_name: string; labels?: string[] };
        if (labels && state.denyLabels) { reply({ error: token }, 403); return; }
        const status = state.forkErrors.shift();
        if (status) { reply({ error: token }, status); return; }
        assert.ok(!sprites.has(target), "duplicate fork");
        await state.beforeFork(target);
        const member = { ...sprite, name: target, status: "running", labels: labels ?? [...sprite.labels] };
        sprites.set(target, member);
        state.onFork(target);
        if (state.loseForkReply) res.destroy();
        else reply({ type: "fork", sprite: member });
      } else if (action === "checkpoint") {
        const { id } = body as { id: string };
        checkpoints.set(name, id);
        res.writeHead(200).end([{ data: "  ID: " + id, type: "info" }, { data: "checkpoint created", type: "complete" }]
          .map(event => JSON.stringify(event) + "\n").join(""));
      } else if (action === "checkpoints" && method === "DELETE") {
        assert.equal(sub, checkpoints.get(name));
        checkpoints.delete(name);
        empty();
      } else if (action === "checkpoints") reply({ checkpoints: checkpoints.has(name) ? [{ id: checkpoints.get(name) }] : [] });
      else if (action === "keep-awake") reply({ keep_awake_until_ms: 0 });
      else if (action === "services" && suffix === "logs") {
        res.write(JSON.stringify({ type: "log", data: state.logs }) + "\n");
        res.end('{"type":"logs_status","status":"complete"}\n');
      } else if (action === "services" && method === "PUT") {
        if (state.refuseService) reply({ type: "error", error: state.logs });
        else {
          services.set(name, body);
          ok();
        }
      } else if (action === "services" && method === "DELETE") {
        services.delete(name);
        ok();
      } else if (action === "services" && method === "GET") {
        if (services.has(name)) reply(services.get(name));
        else reply({ error: token }, 404);
      } else assert.fail("Unexpected Sprite endpoint");
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  const sockets = new WebSocketServer({ server });
  function codexSession(socket: WebSocket, req: IncomingMessage, command: Command) {
    const session = ++state.sessions;
    try {
      assert.equal(req.headers.authorization, "Bearer " + state.workerToken);
      assert.equal(req.headers["sprites-api-beta"], config.apiVersion);
    } catch (error) {
      errors.push(error);
      socket.terminate();
      return;
    }
    state.log.push({ kind: "session", session, command });
    let pending = "";
    const send = (code: number, bytes: string) => socket.send(Buffer.concat([Buffer.from([code]), Buffer.from(bytes)]));
    const answer = (method: string): unknown => {
      if (method === "environment/info") return { cwd: pathToFileURL(SPRITE_WORK).href };
      if (method === "fs/getMetadata") return { exists: false, isFile: false };
      if (method === "fs/readFile") return { contents: "" };
      if (method === "fixture/read-write") return { contents: "SPRITE_VALUE" };
      if (method === "process/start") return { processId: "p-" + ++state.processes };
      return { ok: true };
    };
    socket.on("message", (data: Buffer, binary) => {
      try {
        assert.ok(binary);
        if (data[0] === 4) {
          socket.send(Buffer.from([3, 0]));
          return;
        }
        assert.equal(data[0], 0);
        pending += data.subarray(1).toString();
        for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          const message = JSON.parse(line) as { id?: string | number; method?: string; params?: unknown };
          state.log.push({ kind: "request", session, command, id: message.id, method: message.method, params: message.params, line });
          if (message.method !== undefined && message.method === state.dropOn) {
            socket.terminate();
            return;
          }
          if (message.method !== undefined && message.id !== undefined)
            send(1, JSON.stringify({ id: message.id, result: answer(message.method) }) + "\n");
        }
      } catch (error) {
        errors.push(error);
        socket.terminate();
      }
    });
  }
  sockets.on("connection", (socket, req) => {
    calls.push({ method: "WS", url: req.url! });
    const url = new URL(req.url!, "http://127.0.0.1");
    const args = url.searchParams;
    const env = Object.fromEntries(args.getAll("env").map(entry => {
      const at = entry.indexOf("=");
      return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
    }));
    const command: Command = { argv: args.getAll("cmd"), cwd: args.get("dir") ?? undefined, user: args.get("user")!, ...args.has("env") && { env } };
    commands.push(command);
    const chunks: Buffer[] = [];
    if (!sprites.has(url.pathname.split("/")[3])) {
      socket.terminate();
      return;
    }
    socket.send(JSON.stringify({ type: "session_info", session_id: "session", tty: false }));
    if (command.argv.length === CODEX_EXEC_ARGV.length && CODEX_EXEC_ARGV.every((arg, index) => command.argv[index] === arg)) {
      codexSession(socket, req, command);
      return;
    }
    if (state.workerExec && command.argv[2] === "attach") {
      try {
        assert.ok(req.headers.authorization === "Bearer " + state.workerToken);
        assert.equal(req.headers["sprites-api-beta"], config.apiVersion);
        assert.ok(sprites.has(url.pathname.split("/")[3]));
        state.workerExec(socket);
      } catch (error) {
        errors.push(error);
        socket.terminate();
      }
      return;
    }
    socket.on("message", (data: Buffer, binary) => {
      try {
        assert.ok(req.headers.authorization === "Bearer " + token);
        assert.equal(req.headers["sprites-api-beta"], config.apiVersion);
        assert.ok(binary);
        if (data[0] === 0) chunks.push(data.subarray(1));
        else {
          assert.deepEqual(data, Buffer.from([4]));
          const bytes = Buffer.concat(chunks);
          streams.push({ command, bytes });
          const exit = state.streamExit(command, bytes);
          const output = state.streamOutput(command);
          if (output.stdout) socket.send(Buffer.concat([Buffer.from([1]), Buffer.from(output.stdout)]));
          if (output.stderr) socket.send(Buffer.concat([Buffer.from([2]), Buffer.from(output.stderr)]));
          if (exit === "drop") socket.terminate();
          else if (exit !== "hang") socket.send(Buffer.from([3, exit]));
        }
      } catch (error) {
        errors.push(error);
        socket.terminate();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    if (errors.length) throw errors[0];
    publicOnly({ calls, commands });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const apiUrl = "http://" + address.address + ":" + address.port;
  const api = new HttpSpritesApi({ apiUrl, apiVersion: config.apiVersion }, token);
  const reopen = (): SpriteHost => {
    const ledger = new SpriteLedger(dir, key, config.namePrefix);
    return { api, ledger, smoke, gate: new SpriteBudget(config, ledger, api), ownerLabel: spriteOwnerLabel(key), launches: { recovered: false, active: new Set() } };
  };
  const host = reopen();
  const golden = new GoldenSprites(host, installation, config.golden);
  async function build(commit = image.commit) {
    await host.gate.refresh();
    const result = await golden.ensure({ ...image, commit }, () => Readable.from(["golden-bundle"]));
    assert.equal(result.status, "ready");
    return result.name;
  }
  return { dir, key, config, apiUrl, api, host, reopen, sprites, services, calls, commands, streams, state, build, installation, golden };
}

export async function codexMember(t: TestContext, memberId = "member") {
  const f = await fixture(t);
  const source = await f.build();
  const launches = new SpriteLaunches(f.host, new SpriteLaunchStore(f.dir, f.key), { openSeed: seed });
  await launches.recover();
  const member = await launches.launch(request(source, memberId));
  assert.equal(member.status, "started");
  const name = member.name;
  f.state.log.length = 0;
  f.state.sessions = 0;
  return {
    f, name,
    bootstrap: { name, token: f.state.workerToken, apiUrl: f.apiUrl, apiVersion: f.config.apiVersion },
    owner: { stateDir: f.dir, key: f.key, runId: "run", memberId },
  };
}
