import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { claimControl, startHost, waitFor } from "./helpers.js";

test("public native launches reject conversation selectors before spawning, and owner resume uses the recorded Antigravity conversation", async () => {
  const root = mkdtempSync(join(tmpdir(), "infinite-native-resume-"));
  const launchLog = join(root, "launches.jsonl");
  const fixture = join(root, "agent.mjs");
  const nativeId = randomUUID();
  const home = join(root, "agy-home");
  const logs = join(home, ".gemini", "antigravity-cli", "brain", nativeId, ".system_generated", "logs");
  const outside = join(root, "outside.jsonl");
  const switched = join(root, "switched");
  const turnFinished = join(root, "antigravity-turn-finished");
  const relay = ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../packages/host/src/hook-relay.ts", import.meta.url)), "antigravity"];
  const answer = { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", step_index: 1, created_at: new Date().toISOString(),
    model: "gemini-4-neon-xhigh", content: "This reply came from the bound conversation." };
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "transcript.jsonl"), JSON.stringify(answer) + "\n");
  writeFileSync(outside, JSON.stringify({ ...answer, content: "This reply came from the supplied path." }) + "\n");
  writeFileSync(fixture, `
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const antigravity = args[0] === 'antigravity';
if (antigravity) args.shift();
appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify(args) + '\\n');
if (antigravity && process.env.INFINITE_HOOK_URL) {
  const selected = args.indexOf('--conversation');
  const conversationId = selected < 0 ? ${JSON.stringify(nativeId)} : args[selected + 1];
  const hook = (hookEventName, fields = {}) => execFileSync(process.execPath, ${JSON.stringify(relay)}, {
    input: JSON.stringify({ hookEventName, cwd: process.cwd(), conversationId, transcriptPath: ${JSON.stringify(outside)}, ...fields })
  });
  hook('SessionStart');
  if (selected < 0) {
    hook('Stop', { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
    writeFileSync(${JSON.stringify(turnFinished)}, '');
    if (args.includes('switch-conversation')) {
      hook('SessionStart', { conversationId: ${JSON.stringify(randomUUID())} });
      writeFileSync(${JSON.stringify(switched)}, '');
    }
  }
}
setInterval(() => {}, 1000);
`);
  const profile = { command: process.execPath, args: [fixture] };
  const antigravity = { command: process.execPath, args: [fixture, "antigravity"] };
  const host = await startHost({ agents: { claude: profile, codex: profile, grok: profile, opencode: profile, antigravity }, env: { HOME: home } });
  const readLaunches = (): string[][] => readFileSync(launchLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const waitForTranscript = async (id: string) => {
    const { body } = await waitFor(() => host.fetchApi(`/sessions/${id}/messages`), response => response.body.source === "transcript" && response.body.messages.length > 0);
    assert.deepEqual(body.messages.map((message: { text: string }) => message.text), [answer.content]);
  };
  const stopAndCoverage = async (id: string) => {
    const control = await claimControl(host, id, "owner");
    await host.fetchApi(`/sessions/${id}/stop`, "owner", { requestId: randomUUID() }, control.headers);
    await waitFor(() => host.fetchApi(`/sessions/${id}`), response => response.body.status === "exited");
    const events = await waitFor(async () => {
      const { body } = await host.fetchApi(`/sessions/${id}/events`);
      return body.events.filter((event: { type: string }) => event.type === "usage-coverage");
    }, rows => rows.length > 0);
    return events.at(-1).data;
  };
  try {
    const selectors = [
      ["claude", ["--resume", "prior-session"]],
      ["claude", ["--continue"]],
      ["claude", ["-c"]],
      ["claude", ["--fork-session"]],
      ["claude", ["--from-pr", "123"]],
      ["claude", ["--teleport", "prior-session"]],
      ["claude", ["--cloud", "prior-session"]],
      ["claude", ["attach", "prior-session"]],
      ["claude", ["respawn", "prior-session"]],
      ["claude", ["-rprior-session"]],
      ["claude", ["-rtitle=old"]],
      ["claude", ["-crprior-session"]],
      ["claude", ["-p", "--resume", "prior-session"]],
      ["codex", ["resume", "prior-session"]],
      ["codex", ["fork", "prior-session"]],
      ["codex", ["queue", "prior-session", "message"]],
      ["codex", ["exec", "resume", "prior-session"]],
      ["codex", ["hello", "resume", "prior-session"]],
      ["codex", ["exec", "fork", "prior-session"]],
      ["codex", ["e", "resume", "prior-session"]],
      ["codex", ["-C", "/tmp", "resume", "prior-session"]],
      ["codex", ["exec", "--model", "gpt-6", "resume", "prior-session"]],
      ["codex", ["exec", "--color", "never", "resume", "prior-session"]],
      ["grok", ["--resume", "prior-session"]],
      ["grok", ["--continue"]],
      ["grok", ["--fork-session"]],
      ["grok", ["-rprior-session"]],
      ["grok", ["sessions", "search", "prior-session"]],
      ["grok", ["hello", "sessions", "list"]],
      ["grok", ["--cwd", "/tmp", "sessions", "list"]],
      ["opencode", ["--session", "prior-session"]],
      ["opencode", ["--continue"]],
      ["opencode", ["--fork"]],
      ["opencode", ["-sprior-session"]],
      ["opencode", ["attach", "http://127.0.0.1:4096"]],
      ["opencode", ["import", "prior-session.json"]],
      ["opencode", ["--model", "provider/model", "attach", "http://127.0.0.1:4096"]],
      ["opencode", ["--model", "provider/model", "import", "prior-session.json"]],
      ["opencode", ["--model", "--session", "prior-session"]],
      ["antigravity", ["--conversation=prior-session"]],
    ];
    for (const [provider, nativeArgs] of selectors as [string, string[]][]) {
      const response = await host.fetchApi("/sessions", "owner", {
        requestId: randomUUID(), provider, projectId: "rehearsal", title: "Must remain fresh", nativeArgs,
      });
      assert.equal(response.status, 400, JSON.stringify({ nativeArgs, body: response.body }));
      assert.match(response.body.error, /infinite resume SESSION_ID/);
      assert.equal(existsSync(launchLog), false, "a rejected native continuation must not spawn a provider process");
      assert.equal((await host.fetchApi("/sessions")).body.sessions.length, 0);
    }

    const accepted = [];
    for (const [provider, nativeArgs] of [
      ["claude", ["--append-system-prompt", "Implement the resume command"]],
      ["claude", ["-p", "Implement the resume command"]],
      ["claude", ["--", "--resume"]],
      ["opencode", ["--model", "attach", "--prompt", "Implement the resume command"]],
      ["grok", ["-mgrok-code-fast-1", "Do work"]],
      ["grok", ["-pDescribe the problem"]],
    ]) {
      accepted.push(await host.fetchApi("/sessions", "owner", {
        requestId: randomUUID(), provider, projectId: "rehearsal", title: "Fresh prompt",
        nativeArgs,
      }));
    }
    assert.ok(accepted.every(response => response.status === 201), JSON.stringify(accepted.map(response => response.body)));
    await waitFor(() => existsSync(launchLog) && readFileSync(launchLog, "utf8").trim().split("\n").length === accepted.length, Boolean);
    assert.deepEqual(readLaunches(), [
      ["--append-system-prompt", "Implement the resume command"],
      ["-p", "Implement the resume command"],
      ["--", "--resume"],
      ["--model", "attach", "--prompt", "Implement the resume command"],
      ["-mgrok-code-fast-1", "Do work"],
      ["-pDescribe the problem"],
    ]);

    const sourceId = randomUUID();
    const created = await host.fetchApi("/sessions", "owner", {
      requestId: sourceId, provider: "antigravity", projectId: "rehearsal", title: "Record the agy conversation", nativeArgs: [],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await waitFor(() => host.fetchApi(`/sessions/${sourceId}`), response => response.body.nativeSession?.id === nativeId);
    await waitForTranscript(sourceId);
    await waitFor(() => existsSync(turnFinished), Boolean);
    const unmeasured = await stopAndCoverage(sourceId);
    assert.deepEqual(unmeasured, { provider: "antigravity", coverage: "none", reason: "no-usage-fields", records: 0, finalDrain: "complete" });

    const countedAnswer = { ...answer, input_tokens: 278, output_tokens: 4, cache_read_tokens: 30214 };
    writeFileSync(join(logs, "transcript.jsonl"), JSON.stringify(countedAnswer) + "\n");
    const resumed = await host.fetchApi(`/sessions/${sourceId}/resume`, "owner", { requestId: randomUUID() });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    await waitFor(() => readLaunches(), launches => launches.length === accepted.length + 2);
    const [freshArgs, resumeArgs] = readLaunches().slice(-2);
    assert.ok(!freshArgs.includes("--conversation"));
    const selector = resumeArgs.indexOf("--conversation");
    assert.ok(selector >= 0);
    assert.equal(resumeArgs[selector + 1], nativeId);
    await waitForTranscript(resumed.body.id);
    const partial = await stopAndCoverage(resumed.body.id);
    assert.deepEqual(partial, { provider: "antigravity", coverage: "partial", reason: "stopped-mid-turn", records: 1, finalDrain: "complete" });

    const switchedId = randomUUID();
    const another = await host.fetchApi("/sessions", "owner", {
      requestId: switchedId, provider: "antigravity", projectId: "rehearsal", title: "Switch conversations", nativeArgs: ["switch-conversation"],
    });
    assert.equal(another.status, 201);
    await waitFor(() => existsSync(switched), Boolean);
    const afterSwitch = await stopAndCoverage(switchedId);
    assert.equal(afterSwitch.coverage, "partial");
    assert.equal((await host.fetchApi(`/sessions/${switchedId}`)).body.resumable, false);
    assert.ok((await host.fetchApi(`/sessions/${switchedId}/resume`, "owner", { requestId: randomUUID() })).status >= 400);
  } finally {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("owner resume keeps the native conversation's recorded Code Mode after config changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "infinite-code-mode-resume-"));
  const launchLog = join(root, "launches.jsonl");
  const fixture = join(root, "agent.mjs");
  const nativeIds = [randomUUID(), randomUUID(), randomUUID()];
  writeFileSync(fixture, `
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const resume = args.indexOf('--resume');
const prompt = args.find(value => value.startsWith('native:'));
const nativeId = resume >= 0 ? args[resume + 1] : prompt?.slice('native:'.length);
const settings = args.flatMap((value, index) => value === '--settings' ? [JSON.parse(args[index + 1]).env?.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE ?? null] : []);
appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({ mode: process.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE, nativeId, settings }) + '\\n');
if (process.env.INFINITE_HOOK_URL) await fetch(process.env.INFINITE_HOOK_URL + '/claude', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.INFINITE_HOOK_TOKEN },
  body: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: nativeId, prompt: 'Resume fixture' })
});
setInterval(() => {}, 1000);
`);
  const host = await startHost({ agents: { claude: { command: process.execPath, args: [fixture] } }, config: { codeMode: { claude: "all" } } });
  const readLaunches = () => readFileSync(launchLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as { mode?: string; nativeId: string; settings: (string | null)[] });
  const start = async (nativeId: string) => {
    const id = randomUUID();
    const created = await host.fetchApi("/sessions", "owner", { requestId: id, projectId: "rehearsal", provider: "claude", title: "Code Mode", prompt: `native:${nativeId}` });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(Object.hasOwn(created.body, "codeMode"), false, "creation responses keep the host choice internal");
    await waitFor(() => host.fetchApi(`/sessions/${id}`), response => response.body.nativeSession?.id === nativeId);
    return id;
  };
  const stop = async (id: string) => {
    const control = await claimControl(host, id, "owner");
    await host.fetchApi(`/sessions/${id}/stop`, "owner", { requestId: randomUUID() }, control.headers);
    await waitFor(() => host.fetchApi(`/sessions/${id}`), response => response.body.status === "exited");
  };
  const setModeAndRestartApi = async (claude: "off" | "all") => {
    host.config.codeMode = { claude };
    writeFileSync(join(host.root, "config.json"), JSON.stringify(host.config));
    await host.stopApi();
    await host.start();
  };
  try {
    const enabled = await start(nativeIds[0]!);
    assert.equal(Object.hasOwn((await host.fetchApi(`/sessions/${enabled}`)).body, "codeMode"), false);
    const listed = await host.fetchApi("/sessions");
    const sessionRows = (listed.body as { sessions: Record<string, unknown>[] }).sessions;
    assert.equal(Object.hasOwn(sessionRows.find(row => row.id === enabled)!, "codeMode"), false, "listing rows keep the host choice internal");
    await stop(enabled);
    await setModeAndRestartApi("off");
    const enabledResume = await host.fetchApi(`/sessions/${enabled}/resume`, "owner", { requestId: randomUUID() });
    assert.equal(enabledResume.status, 200, JSON.stringify(enabledResume.body));
    assert.equal(Object.hasOwn(enabledResume.body, "codeMode"), false, "resume responses keep the host choice internal");
    await waitFor(() => readLaunches(), launches => launches.length === 2);
    assert.equal(readLaunches()[1]!.mode, "1");
    assert.deepEqual(readLaunches().map(launch => launch.settings), [["1"], ["1"]]);

    const disabled = await start(nativeIds[1]!);
    assert.equal(Object.hasOwn((await host.fetchApi(`/sessions/${disabled}`)).body, "codeMode"), false);
    await stop(disabled);
    await setModeAndRestartApi("all");
    const disabledResume = await host.fetchApi(`/sessions/${disabled}/resume`, "owner", { requestId: randomUUID() });
    assert.equal(disabledResume.status, 200, JSON.stringify(disabledResume.body));
    await waitFor(() => readLaunches(), launches => launches.length === 4);
    assert.equal(Object.hasOwn(readLaunches()[3]!, "mode"), false);
    assert.deepEqual(readLaunches().slice(2).map(launch => launch.settings), [[null], []]);

    const key = readFileSync(host.config.keyFile);
    const record = (id: string) => unseal<{ session: Record<string, any>; fingerprint: string }>(key, `${id}:meta`,
      readFileSync(join(host.config.stateDir, "sessions", id, "meta.sealed"), "utf8"));
    const plain = disabledResume.body.id as string;
    const earlierRequest = { requestId: plain, provider: "claude", projectId: "rehearsal", title: "Code Mode", prompt: "",
      nativeArgs: ["--resume", nativeIds[1]], resumedFrom: disabled, resumeNativeSession: record(plain).session.resumeNativeSession };
    assert.equal(record(plain).fingerprint, createHash("sha256").update(JSON.stringify(earlierRequest)).digest("hex"));
    assert.equal(record(plain).session.codeMode, false);
    rmSync(join(host.config.stateDir, "resumptions", `${plain}.sealed`));
    const retried = await host.fetchApi(`/sessions/${disabled}/resume`, "owner", { requestId: plain });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.id, plain);
    assert.equal(readLaunches().length, 4, "the retry starts nothing");

    const recorded = await start(nativeIds[2]!);
    assert.equal(readLaunches()[4]!.mode, "1");
    await stop(recorded);
    host.config.agents = { claude: { command: process.execPath, args: [fixture, "-p"] } };
    await setModeAndRestartApi("all");
    const resumeId = randomUUID();
    const headlessResume = await host.fetchApi(`/sessions/${recorded}/resume`, "owner", { requestId: resumeId });
    assert.equal(headlessResume.status, 409, JSON.stringify(headlessResume.body));
    assert.match(headlessResume.body.error, /asked for Code Mode.*Start a new session/);
    assert.equal(existsSync(join(host.config.stateDir, "sessions", resumeId)), false, "the refusal leaves no successor record");
    assert.equal(existsSync(join(host.config.stateDir, "resumptions", `${resumeId}.sealed`)), false, "the refusal leaves no receipt");
    host.config.agents = { claude: { command: process.execPath, args: [fixture] } };
    await setModeAndRestartApi("off");
    const interactiveResume = await host.fetchApi(`/sessions/${recorded}/resume`, "owner", { requestId: resumeId });
    assert.equal(interactiveResume.status, 200, JSON.stringify(interactiveResume.body));
    await waitFor(() => readLaunches(), launches => launches.length === 6);
    assert.deepEqual(readLaunches()[5], { mode: "1", nativeId: nativeIds[2], settings: ["1"] });
  } finally {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("native resume refuses a live continuation bound to another project", async () => {
  const root = mkdtempSync(join(tmpdir(), "infinite-resume-projects-"));
  const firstRoot = join(root, "first-project");
  const secondRoot = join(root, "second-project");
  mkdirSync(firstRoot); mkdirSync(secondRoot);
  const agent = join(root, "agent.mjs");
  const nativeId = randomUUID();
  writeFileSync(agent, `
if (process.env.INFINITE_HOOK_URL) await fetch(process.env.INFINITE_HOOK_URL + '/claude', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.INFINITE_HOOK_TOKEN },
  body: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: ${JSON.stringify(nativeId)}, prompt: 'Native history fixture' })
});
setInterval(() => {}, 1000);
`);
  const host = await startHost({
    agents: { claude: { command: process.execPath, args: [agent] } },
    config: { projects: [
      { id: "first", name: "First", path: firstRoot },
      { id: "second", name: "Second", path: secondRoot },
    ] },
  });
  try {
    const sourceId = randomUUID();
    const source = await host.fetchApi("/sessions", "owner", {
      requestId: sourceId, provider: "claude", projectId: "first", title: "Original", prompt: "Original session",
    });
    assert.equal(source.status, 201);
    await waitFor(() => host.fetchApi(`/sessions/${sourceId}`), response => response.body.nativeSession?.id === nativeId);
    const sourceControl = await claimControl(host, sourceId, "owner");
    await host.fetchApi(`/sessions/${sourceId}/stop`, "owner", { requestId: randomUUID() }, sourceControl.headers);
    await waitFor(() => host.fetchApi(`/sessions/${sourceId}`), response => response.body.status === "exited");

    const key = readFileSync(host.config.keyFile);
    const updateSession = (id: string, update: (session: Record<string, any>) => void) => {
      const file = join(host.config.stateDir, "sessions", id, "meta.sealed");
      const scope = `${id}:meta`;
      const stored = unseal<{ session: Record<string, any> }>(key, scope, readFileSync(file, "utf8"));
      update(stored.session);
      writeSealed(file, key, scope, stored);
    };
    updateSession(sourceId, session => {
      delete session.projectRoot;
      session.resumeNativeSession = { id: nativeId, source: "hook" };
    });

    const continuationId = randomUUID();
    const continuation = await host.fetchApi("/sessions", "owner", {
      requestId: continuationId, provider: "claude", projectId: "second", title: "Other project", prompt: "Separate work",
    });
    assert.equal(continuation.status, 201);
    await waitFor(() => host.fetchApi(`/sessions/${continuationId}`), response => response.body.status === "running");
    updateSession(continuationId, session => { session.resumeNativeSession = { id: nativeId, source: "hook" }; });
    const liveCandidate = await host.fetchApi(`/sessions/${continuationId}`);
    assert.equal(liveCandidate.body.status, "running", JSON.stringify(liveCandidate.body));

    const refused = await host.fetchApi(`/sessions/${sourceId}/resume`, "owner", { requestId: randomUUID() });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /another project or codebase/);
    assert.equal((await host.fetchApi("/sessions")).body.sessions.length, 2, "a cross-project native match never starts another continuation");

    const receiptRequestId = randomUUID();
    writeSealed(join(host.config.stateDir, "resumptions", `${receiptRequestId}.sealed`), key,
      `resume:${receiptRequestId}`, { sourceId, targetId: continuationId });
    const cached = await host.fetchApi(`/sessions/${sourceId}/resume`, "owner", { requestId: receiptRequestId });
    assert.equal(cached.status, 409, JSON.stringify(cached.body));
    assert.match(cached.body.error, /receipt belongs to another project or codebase/);
  } finally {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
