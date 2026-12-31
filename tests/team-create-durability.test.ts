import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { TeamError } from "../packages/host/src/team-workspace.js";
import type { TeamService } from "../packages/host/src/teams.js";
import { waitFor } from "./helpers.js";
import { fixture } from "./team-fixture.js";

async function createTwice(flag: "wx" | "r", failingOpen: number) {
  const f = await fixture("none", undefined, {}, { noServer: true });
  const fsModule = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const openSync = fsModule.openSync;
  try {
    const teams = await f.openTeamService({ start: false });
    const directory = join(f.host.config.stateDir, "teams"), request = f.create();
    let opened = 0;
    fsModule.openSync = ((...args: Parameters<typeof openSync>) => {
      if (String(args[0]).startsWith(directory) && args[1] === flag && ++opened >= failingOpen) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
      return openSync(...args);
    }) as typeof openSync;
    syncBuiltinESMExports();
    const first = await teams.create(request).then(() => "created", (error: { code?: string }) => error.code);
    fsModule.openSync = openSync;
    syncBuiltinESMExports();
    assert.equal((await teams.create(request)).id, request.requestId);
    const starts = () => teams.list().flatMap(run => run.events.filter(event => event.text.startsWith("Isolated project ready"))).length;
    await waitFor(async () => starts(), count => count > 0, 20_000);
    return { first, teams: teams.list().length, starts: starts() };
  } finally {
    fsModule.openSync = openSync;
    syncBuiltinESMExports();
    await f.close();
  }
}

for (const [failure, flag] of [["before the record is on the disk", "wx"], ["while the directory is synced", "r"]] as const) {
  test(`a team whose save fails ${failure} starts when the same request is sent again`, { timeout: 60_000 }, async () => {
    assert.deepEqual(await createTwice(flag, 1), { first: "EIO", teams: 1, starts: 1 });
  });
}

test("a team whose record can be written only once while it is created starts once when the same request is sent again", { timeout: 60_000 }, async () => {
  const { teams, starts } = await createTwice("wx", 2);
  assert.deepEqual({ teams, starts }, { teams: 1, starts: 1 });
});

test("a team whose preparation fails at once is in the list, blocked with the reason", { timeout: 60_000 }, async () => {
  const f = await fixture("none", undefined, {}, { noServer: true });
  const request = f.create(), reason = "The host has no copy of this repository yet.";
  const listedAtFailure: boolean[] = [];
  try {
    const teams: TeamService = await f.openTeamService({ start: false, source: {
      isGithub: () => true, mirrorPath: () => f.source, status: () => ({ mode: "github", repository: "example/app", baseBranch: "main" }),
      refresh: () => { listedAtFailure.push(teams.isActiveRun(request.requestId)); throw new TeamError(409, "source-unavailable", reason); },
    } });
    assert.equal((await teams.create(request)).id, request.requestId);
    assert.equal(teams.get(request.requestId).id, request.requestId);
    const run = await waitFor(async () => teams.get(request.requestId), team => team.status === "blocked");
    assert.equal(run.reason, reason);
    assert.equal((await teams.create(request)).status, "blocked");
    assert.equal(teams.list().length, 1);
    assert.deepEqual(listedAtFailure, [false], "the preparation did not fail before the team was in the list, so this run does not cover that moment");
  } finally { await f.close(); }
});
