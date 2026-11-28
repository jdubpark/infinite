import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Manager } from "../packages/host/src/manager.js";
import type { Config } from "../packages/host/src/types.js";
import { missionHarness } from "./mission-harness.js";

const FIXTURE = resolve("tests/fixtures/permission-reviewer.mjs");
const scout = { id: "scout", label: "Scout", provider: "opencode", model: "example/scout" };

async function attempt(sudo: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "opencode-member-"));
  const log = join(dir, "launches.jsonl");
  const executable = join(dir, "opencode");
  const env = `PERMISSION_FIXTURE_VERSION=2.4.2 PERMISSION_FIXTURE_LOG='${log}'`;
  writeFileSync(executable, `#!/bin/sh\n${env} exec '${process.execPath}' '${FIXTURE}' "$@"\n`, { mode: 0o755 });
  const fakeSudo = join(dir, "sudo");
  writeFileSync(fakeSudo, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  let config!: Config;
  const harness = missionHarness({ configure: c => {
    config = c;
    c.agents.opencode = sudo ? { command: fakeSudo, args: ["-n", "-H", "-u", "infinite-agent", "--", executable] } : { command: executable, args: [] };
  } });
  harness.open();
  const manager = new Manager(config, readFileSync(config.keyFile));
  try {
    const create = (manager as unknown as { createOnce(request: unknown, trusted: boolean): Promise<unknown> }).createOnce.bind(manager);
    const result = await create({ requestId: randomUUID(), provider: "opencode", projectId: "api", title: "Member", prompt: "work", teamModelProfile: scout }, false).then(() => "started", (error: Error) => error.message);
    const launches = (() => { try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { argv: string[] }); } catch { return []; } })();
    return { result, launches };
  } finally { await harness.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("an OpenCode 2 member is refused when the host launches OpenCode directly", { timeout: 60_000 }, async () => {
  const { result, launches } = await attempt(false);
  assert.match(result, /root-owned sudo wrapper/);
  assert.deepEqual(launches, []);
});

test("an OpenCode 2 member behind sudo is refused before any process runs when the wrapper is not the root-owned isolating one", { timeout: 60_000 }, async () => {
  const { result, launches } = await attempt(true);
  assert.match(result, /OpenCode 2 member refused/);
  assert.match(result, /agent-wrapper\.sh/);
  assert.deepEqual(launches, [], "only the version probe ran");
});
