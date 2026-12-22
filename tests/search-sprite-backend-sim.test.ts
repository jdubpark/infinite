import assert from "node:assert/strict";
import test from "node:test";
import { searchStateSchema } from "../packages/host/src/search-engine.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import { searchBackend, searchBackendKey, searchBackendMatches, searchForkRetired } from "../packages/host/src/team-search-backend.js";
import type { Config } from "../packages/host/src/types.js";

const run = { projectId: "compiler" };
const checkId = "40129c62-d0b8-4498-a629-33e57a39a203";
const project = spritesConfigSchema.parse({
  tokenPath: "/run/example", members: { projects: [run.projectId], roles: ["implementer"] },
  golden: { claudeVersion: "1.0.0" }, pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 },
});
const stored = {
  id: "search", decisionKey: "parser", state: "armed", start: "after-fail", mode: "live",
  command: "check", criterionId: "parser", baseCommit: "a".repeat(40),
  base: { result: "fail-check", at: "2026-01-01T00:00:00.000Z", ms: 1, receiptId: checkId },
  contestants: [{ memberId: "first", profileId: "one" }],
};

function simulate(seed: number, fault?: "binding" | "cleanup" | "receipt") {
  let value = seed;
  const next = () => value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
  const config = { sprites: structuredClone(project) } as Config;
  const record = { state: "creating", owner: { kind: "check", runId: "run", checkId } };
  const service = {
    config: structuredClone(project), checks: { open() {} }, ledger: { records: () => [record] },
  } as unknown as SpritesService;
  const key = searchBackendKey(config, service, run);
  assert.match(key!, /^[a-f0-9]{64}$/);
  let snapshot = JSON.stringify({ ...stored, spriteBackend: key });
  for (let i = 0; i < 96; i++) {
    const use = next() >>> 27;
    const live = use % 5;
    record.state = ["creating", "live", "retiring", "deleted"][(next() >>> 22) % 4]!;
    config.sprites = live === 1 ? undefined : structuredClone(project);
    service.config.golden!.claudeVersion = live === 2 || live === 4 ? "2.0.0" : "1.0.0";
    if (live === 4) config.sprites!.golden!.claudeVersion = "2.0.0";
    const runtime = live === 1 || live === 3 ? undefined : service;
    const restored = searchStateSchema.parse(JSON.parse(snapshot));
    if (fault === "receipt") delete restored.base!.receiptId;
    const matches = searchBackendMatches(config, runtime, run, restored);
    const clean = searchForkRetired(runtime, "run", checkId);
    assert.equal(fault === "binding" ? true : matches, live === 0, "binding");
    assert.equal(fault === "cleanup" ? true : clean, !!runtime && record.state === "deleted", "cleanup");
    assert.equal(restored.base!.receiptId, checkId, "receipt");
    snapshot = JSON.stringify(restored);
  }
}

test("search keeps its backend and gate receipt across reloads and fences unretired forks", t => {
  const seed = 883139;
  t.diagnostic("seed " + seed);
  simulate(seed);
  for (const fault of ["binding", "cleanup", "receipt"] as const)
    assert.throws(() => simulate(seed, fault), new RegExp(fault));
});

test("the host never substitutes a local check for an incomplete Sprite service", () => {
  const configured = { sprites: project } as Config;
  const service = { config: project, checks: {} } as SpritesService;
  assert.equal(searchBackend(configured, service, run), "unavailable");
  assert.equal(searchBackend(configured, undefined, run), "unavailable");
  assert.equal(searchBackend({} as Config, service, run), "unavailable");
  assert.equal(searchBackend(configured, undefined, { projectId: "other" }), "local");
  assert.equal(searchBackendMatches(configured, service, run, {}), false);
  assert.equal(searchForkRetired(service, "run", checkId), false);
});
