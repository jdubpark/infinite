import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { BASELINE_FILE, readBaseline } from "../packages/host/src/fuse/baseline.js";
import { FuseService } from "../packages/host/src/fuse/service.js";
import { createFuseSpendReader } from "../packages/host/src/fuse/usage-reader.js";
import { LaunchHeldError } from "../packages/host/src/host-load.js";
import { Manager } from "../packages/host/src/manager.js";
import { ProviderRegistry, type CustomDriverEntry } from "../packages/host/src/provider-registry.js";
import { createApp } from "../packages/host/src/server.js";
import { ContentError } from "../packages/host/src/session-content.js";
import { permissionEvidenceHash } from "../packages/host/src/team-permissions.js";
import type { Config, Session } from "../packages/host/src/types.js";
import { UsageService } from "../packages/host/src/usage-service.js";
import { readSessions } from "../packages/host/src/usage-store.js";
import { apiClient, endSessionWorkers, inProcessHost, waitFor } from "./helpers.js";

const projectId = "rehearsal";
const timeout = 90_000;
const request = (provider: string) => ({ requestId: randomUUID(), provider, projectId, title: "Direct launch", prompt: "Run the task" });
const refused = (status: number, message: string) => (error: unknown) =>
  error instanceof ContentError && error.status === status && error.message === message;

function driver(executionClass: CustomDriverEntry["executionClass"], program: string): CustomDriverEntry {
  const code = [
    'if (process.env.INFINITE_HOOK_URL || process.env.INFINITE_HOOK_TOKEN) process.exit(41)',
    'if (process.argv.length !== 3 || process.argv[1] !== "driver-argument") process.exit(42)',
    'const emit = value => console.log(JSON.stringify(value))',
    program,
  ].join(";");
  return { executionClass, command: process.execPath, args: ["-e", code, "--", "driver-argument"],
    model: "driver-model", supportsHooks: true, supportsResume: true };
}

const structured = driver("structured-headless", [
  'emit({type:"signal",signal:{kind:"turn-start"}})',
  'emit({type:"text",text:process.argv[2]})',
  'emit({type:"usage",provider:"claude",input:3,output:5})',
  'emit({type:"step_finish",part:{type:"step-finish",id:"step",messageID:"msg",tokens:{input:3,output:5}}})',
  'emit({type:"result",result:"Reported result",usage:{input_tokens:8,output_tokens:2}})',
].join(";"));

const interactive = driver("interactive-pty", [
  'if (process.stdout.isTTY) { console.log("Do you want to proceed? [y/N]"); process.stdin.resume(); }',
  'else { emit({type:"signal",signal:{kind:"prompt-open",prompt:{kind:"permission",title:"Allow this action?"}}}); emit({type:"text",text:"headless ok"}); }',
].join(" "));
const holding = driver("interactive-pty", "process.stdin.resume()");

function assertPrivate(value: unknown) {
  const json = JSON.stringify(value);
  assert.ok(!json.includes(process.execPath));
  assert.doesNotMatch(json, /driver-argument|"command"|"args"|"nativeArgs"|INFINITE_HOOK/);
}

test("a structured driver launches directly with JSONL, shared context and no built-in capabilities", { timeout }, async t => {
  const missingBin = "/nonexistent-infinite-driver/custom-bin";
  const host = await inProcessHost({
    appOptions: { hostVerifier: driver => driver.id === "structured" ? { usageCovered: true, defaultFamily: "gpt" } : undefined },
    configure(config) {
      config.customDrivers = {
        structured,
        broken: { executionClass: "structured-headless", command: missingBin, args: ["--secret-arg"] },
        sdk: driver("api-sdk", ""),
        remote: driver("isolated-remote", ""),
      };
    },
  });
  t.after(() => host.stop());
  const { manager } = host;
  const sessionRequest = request("structured");
  const directory = await host.fetchApi("/providers", "viewer");
  assert.equal(directory.status, 200);
  const entry = directory.body.providers.find((item: { id: string }) => item.id === "structured");
  assert.equal(entry.launchable, true);
  assert.equal(entry.ownerOnlyPrompts, true);
  assert.equal(entry.headlessPermissionChannel, false);
  assert.equal(entry.trust.usageCovered, false);
  assert.equal(entry.trust.defaultFamily, "gpt");
  assertPrivate(entry);
  for (const provider of ["sdk", "remote"]) {
    await assert.rejects(manager.create(request(provider)), refused(400, "This driver execution class cannot be launched directly on the host"));
    const httpRefused = await host.fetchApi("/sessions", "owner", request(provider));
    assert.equal(httpRefused.status, 400);
    assert.equal(httpRefused.body.error, "This driver execution class cannot be launched directly on the host");
  }
  const cmuxRefused = await host.fetchApi("/sessions", "owner", { ...request("structured"), backend: "cmux" });
  assert.equal(cmuxRefused.status, 400);
  assert.equal(cmuxRefused.body.error, "cmux supports Claude and Codex sessions");
  const broken = await manager.create(request("broken"));
  const brokenExit = await waitFor(() => manager.state(broken.id), row => row.status === "exited", 20_000);
  assert.notEqual(brokenExit.exitCode, 0);
  const brokenEvents = manager.events(broken.id, 0, 100).events;
  const brokenJson = JSON.stringify(brokenEvents);
  assert.ok(!brokenJson.includes(missingBin));
  assert.ok(!brokenJson.includes("--secret-arg"));
  assert.ok(brokenEvents.some(event =>
    (event.type === "signal" && event.data.kind === "error" && event.data.message === "The custom driver process failed")
    || (event.type === "lifecycle" && event.data.error === "The custom driver process failed")));
  const viaHttp = await host.fetchApi("/sessions", "owner", request("structured"));
  assert.equal(viaHttp.status, 201);
  assert.equal(viaHttp.body.provider, "structured");
  assert.equal(viaHttp.body.runtime.transport, "headless");
  assertPrivate(viaHttp.body);
  await waitFor(() => manager.state(viaHttp.body.id), row => row.status === "exited", 20_000);
  await assert.rejects(manager.create({ ...sessionRequest, transport: "pty" }), refused(400, "This driver requires headless transport"));
  for (const fields of [{ nativeArgs: [] }, { localUi: true }, { resumedFrom: randomUUID() }]) {
    await assert.rejects(manager.create({ ...sessionRequest, ...fields }), refused(400, "Custom drivers require a new direct production session"));
  }
  manager.projectContexts.setContext(projectId, "Read the project notes", 0);
  const session = await manager.create(sessionRequest);
  assert.ok(session.runtime?.transport === "headless");
  assert.equal(session.runtime.protocol, "jsonl");
  assert.equal(session.model, "driver-model");
  assert.equal(session.headless, undefined);
  assertPrivate(session);
  assertPrivate(manager.meta(session.id));
  const exit = await waitFor(() => manager.state(session.id), row => row.status === "exited", 20_000);
  assert.equal(exit.exitCode, 0);
  assert.equal(exit.permissionChannel, undefined);
  const { events } = manager.events(session.id, 0, 100);
  assert.equal(events.filter(event => event.type === "output").map(event => event.data.text).join(""),
    "Shared project context (version 1, provided by the owner):\nRead the project notes\n\nRun the task");
  assert.deepEqual(events.filter(event => event.type === "signal").map(({ data }) => [data.provider, data.source, data.kind]),
    [["structured", "protocol", "turn-start"], ["structured", "protocol", "turn-end"]]);
  assert.ok(!events.some(event => event.type === "usage" || event.type === "usage-coverage"));
  await assert.rejects(manager.resume(session.id, randomUUID(), "owner"), refused(409, "Custom driver sessions cannot be resumed interactively"));
  const text = await manager.create({ ...request("structured"), protocol: "text" });
  assert.ok(text.runtime?.transport === "headless");
  assert.equal(text.runtime.protocol, "text");
  const completed = await waitFor(() => manager.state(text.id), row => row.status === "exited", 20_000);
  assert.equal(completed.exitCode, 0);
  const raw = manager.events(text.id, 0, 100).events;
  assert.ok(!raw.some(event => event.type === "signal" || event.type === "usage"));
  assert.match(raw.filter(event => event.type === "output").map(event => event.data.text).join(""), /"kind":"turn-start"/);
});

test("custom PTY prompts stay with the owner and headless drops unanswerable prompt signals", { timeout }, async t => {
  const host = await inProcessHost({ configure(config) { config.customDrivers = { interactive }; } });
  t.after(() => host.stop());
  const { manager } = host;
  await assert.rejects(manager.create({ ...request("interactive"), protocol: "jsonl" }), refused(400, "Headless protocol requires headless transport"));
  const ptySession = await manager.create(request("interactive"));
  assert.equal(ptySession.runtime?.transport, "pty");
  assert.equal(ptySession.headless, undefined);
  const state = await waitFor(() => manager.state(ptySession.id), row => row.attention.state === "needs-you", 20_000);
  const prompt = state.attention.prompt;
  assert.ok(prompt);
  assert.equal(prompt.ownerOnly, true);
  assert.equal(prompt.source, "screen");
  const signal = manager.events(ptySession.id, 0, 100).events.find(event => event.type === "signal" && event.data.kind === "prompt-open");
  assert.equal(signal?.data.provider, "interactive");
  assert.partialDeepStrictEqual(signal?.data.prompt, { ownerOnly: true });
  const listed = await waitFor(async () => (await manager.list()).find(row => row.id === ptySession.id), row => !!row?.attention.prompt);
  assert.equal(listed?.attention.prompt?.ownerOnly, true);
  assert.equal(listed?.attention.prompt?.delegable, undefined);
  await assert.rejects(manager.answerSessionPermission(ptySession.id, {
    decisionId: randomUUID(), promptId: prompt.id, option: 0, promptHash: prompt.hash ?? "0".repeat(64),
    evidenceHash: permissionEvidenceHash(prompt), targetCwd: ptySession.cwd,
  }), refused(403, "Only the owner can answer a custom driver request"));
  assert.equal((await manager.state(ptySession.id)).attention.prompt?.id, prompt.id);
  await assert.rejects(manager.resume(ptySession.id, randomUUID()), refused(409, "Custom driver sessions cannot be resumed interactively"));
  const headlessSession = await manager.create({ ...request("interactive"), transport: "headless" });
  assert.equal(headlessSession.runtime?.transport, "headless");
  const exited = await waitFor(() => manager.state(headlessSession.id), row => row.status === "exited", 20_000);
  assert.equal(exited.exitCode, 0);
  const headlessEvents = manager.events(headlessSession.id, 0, 100).events;
  assert.ok(!headlessEvents.some(event => event.type === "signal" && event.data.kind === "prompt-open"));
  assert.equal(headlessEvents.filter(event => event.type === "output").map(event => event.data.text).join(""), "headless ok");
  assert.equal(host.fuse.view().host.hour.launches, 2);
});

test("a failed custom launch releases provisional spend and a started PTY counts once through ledger reconciliation", { timeout }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "inf-driver-")));
  const project = join(root, "project");
  mkdirSync(project);
  const key = randomBytes(32);
  const config: Config = {
    stateDir: join(root, "state"), runDir: join(root, "run"), keyFile: join(root, "key"),
    port: 0, origin: "", environment: "local", tokens: [], agents: {}, enableDemo: false, maxSessions: 2,
    projects: [{ id: projectId, name: "Project", path: project }],
    autonomy: { fuse: { host: { week: { tokens: 100 }, unmeasuredTokenEstimate: 100 } } },
  };
  writeFileSync(config.keyFile, key, { mode: 0o600 });
  const providers = new ProviderRegistry({ interactive, structured });
  const manager = new Manager(config, key, undefined, { providers });
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: key });
  const usage = new UsageService(config, key, manager, store, { reconcileStaleMs: timeout });
  const fuse = new FuseService({ config, key, store, spend: createFuseSpendReader(usage),
    sessionExists: id => existsSync(join(config.stateDir, "sessions", id, "meta.sealed")) });
  t.after(async () => {
    fuse.stop();
    usage.close();
    store.close();
    try { await endSessionWorkers(config); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  manager.useFuse(fuse);
  const rehearsal = new Manager({ ...config, enableDemo: true, deployment: { mode: "tenant-development", tenantId: randomUUID() } },
    key, undefined, { providers });
  await assert.rejects(rehearsal.create(request("structured")), /Tenant development accepts only the rehearsal provider/);
  const launch = (id: string) => readBaseline(join(config.stateDir, BASELINE_FILE), key)?.launches.find(row => row.launchId === id);
  await usage.tick();
  const invalid = { ...request("structured"), cwd: ".." };
  await assert.rejects(manager.create(invalid), refused(400, "The session directory must be inside its project"));
  assert.equal(launch(invalid.requestId)?.state, "released");
  assert.equal(fuse.view().host.week?.tokens, 0);
  assert.equal(await manager.freeSessionSlots(), 2);
  const input = request("interactive");
  const session = await manager.create(input);
  assert.equal(launch(session.id)?.state, "started");
  assert.equal(launch(session.id)?.profileId, "interactive");
  assert.equal((await manager.create(input)).id, session.id);
  assert.equal(fuse.view().host.week?.tokens, 100);
  for (const provider of ["structured", "interactive"]) {
    await assert.rejects(manager.create(request(provider)), { status: 409, code: "fuse-open" });
  }
  assert.equal(fuse.view().host.hour.launches, 2);
  await usage.tick();
  assert.ok(usage.available());
  assert.deepEqual(usage.session(session.id), { measured: false, coverage: "none", coverageReason: "unsupported" });
  const [row] = store.read(db => readSessions(db, { provider: "interactive" }));
  assert.equal(row.sessionId, session.id);
  assert.equal(row.reason, "unsupported");
  assert.equal(row.coverage, "none");
  assert.equal(fuse.view().host.week?.tokens, 100);
});

test("a host restart retains a custom session after its driver is removed", { timeout }, async t => {
  const host = await inProcessHost({ configure(config) { config.customDrivers = { structured }; } });
  const { config, root, tokens } = host;
  let active: ReturnType<typeof createApp> = host;
  const close = async () => {
    const closing = active.closeConnections();
    await new Promise<void>(resolve => active.server.close(() => resolve()));
    await closing;
    await active.missions.idle();
    await active.teams.idle();
  };
  t.after(async () => {
    try { await close(); await endSessionWorkers(config); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const input = request("structured");
  const started = await host.manager.create(input, "owner");
  const exited = await waitFor(() => host.manager.state(started.id), row => row.status === "exited", 20_000);
  assert.equal(exited.exitCode, 0);
  await close();
  await endSessionWorkers(config);
  delete config.customDrivers;
  active = createApp(config, host.manager.key);
  const origin = new URL(host.origin);
  await new Promise<void>(resolve => active.server.listen(0, origin.hostname, resolve));
  const address = active.server.address();
  assert.ok(address && typeof address !== "string");
  config.port = address.port;
  origin.port = String(address.port);
  const list = await apiClient(origin.origin, tokens)("/sessions");
  assert.equal(list.status, 200);
  const row = list.body.sessions.find((session: Session) => session.id === input.requestId);
  assert.equal(row.provider, "structured");
  assert.equal(row.status, "exited");
  assert.equal(row.resumable, false);
  assertPrivate(row);
  await assert.rejects(active.manager.create(request("structured"), "owner"), refused(400, "Provider is not configured on this host"));
});

test("swarm sessions use a canonical child directory and obey host load, slot and fuse admission", { timeout }, async t => {
  const host = await inProcessHost({ configure(config) {
    config.customDrivers = { holding };
    config.maxSessions = 1;
  } });
  t.after(() => host.stop());
  const { manager } = host;
  const root = join(host.root, "swarm"), cwd = join(root, "lane");
  mkdirSync(cwd, { recursive: true });
  const escape = join(root, "escape");
  symlinkSync(host.config.projects[0].path, escape);
  const input = request("holding");
  const spoofed = { ...input, swarmCwd: cwd };
  assert.throws(() => manager.create(spoofed), { status: 400 });
  assert.throws(() => manager.create({ ...input, swarm: { runId: randomUUID(), role: "lane" } } as Parameters<Manager["create"]>[0]), { status: 400 });
  await assert.rejects(manager.createSwarmSession(spoofed, cwd, root), { status: 400 });
  for (const path of [root, host.root, escape, join(root, "missing")]) {
    await assert.rejects(manager.createSwarmSession(input, path, root), refused(400, "Invalid swarm working directory"));
  }
  const held = new Manager({ ...host.config, hostLoad: { minAvailableMemoryGiB: 1, maxLoadPerCpu: 1 } },
    manager.key, () => ({ availableMemoryBytes: 0, load1: 0, cpus: 1 }));
  await assert.rejects(held.createSwarmSession(input, cwd, root), LaunchHeldError);
  assert.equal(host.fuse.view().host.hour.launches, 0);
  const runId = randomUUID();
  const session = await manager.createSwarmSession(input, cwd, root, { runId, role: "lane" });
  assert.equal(session.cwd, realpathSync(cwd));
  assert.equal(session.team, undefined);
  assert.deepEqual(session.swarm, { runId, role: "lane" });
  assert.ok(session.runtime?.transport === "headless");
  assert.equal(session.runtime.protocol, "jsonl");
  assert.equal(host.fuse.view().host.hour.launches, 1);
  await waitFor(() => manager.state(session.id), state => state.status === "running");
  await assert.rejects(manager.createSwarmSession(request("holding"), cwd, root), /configured session limit/);
  await manager.stopSwarmSession(session.id, randomUUID());
  await waitFor(() => manager.state(session.id), state => state.status === "exited");
  assert.equal((await manager.stopSwarmSession(session.id, randomUUID())).status, "exited");
  assert.equal(await manager.freeSessionSlots(), 1);
});
