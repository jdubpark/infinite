import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { waitFor } from "./helpers.js";
import { fixture } from "./team-fixture.js";

for (const [failure, flag] of [["before the record is on the disk", "wx"], ["while the directory is synced", "r"]] as const) {
  test(`a team whose save fails ${failure} starts when the same request is sent again`, { timeout: 60_000 }, async () => {
    const f = await fixture("none", undefined, {}, { noServer: true });
    const fsModule = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    const openSync = fsModule.openSync;
    try {
      const teams = await f.openTeamService({ start: false });
      const directory = join(f.host.config.stateDir, "teams"), request = f.create();
      fsModule.openSync = ((...args: Parameters<typeof openSync>) => {
        if (String(args[0]).startsWith(directory) && args[1] === flag) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
        return openSync(...args);
      }) as typeof openSync;
      syncBuiltinESMExports();
      await assert.rejects(teams.create(request), { code: "EIO" });
      fsModule.openSync = openSync;
      syncBuiltinESMExports();
      assert.equal((await teams.create(request)).id, request.requestId);
      await waitFor(async () => teams.list().find(run => run.id === request.requestId), run => Boolean(run?.events.some(event => event.text.startsWith("Isolated project ready"))), 20_000);
      assert.equal(teams.list().length, 1);
    } finally {
      fsModule.openSync = openSync;
      syncBuiltinESMExports();
      await f.close();
    }
  });
}
