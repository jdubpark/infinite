import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { TeamProject } from "../packages/host/src/team-types.js";
import { hostEntryArgs, waitFor } from "./helpers.js";
import { fixture } from "./team-fixture.js";

const exec = promisify(execFile);

test("the owner corrects a blocked run's checks with repo init", { timeout: 240000 }, async () => {
  const f = await fixture("repeat-failed-check");
  const clientFile = join(f.host.root, "correction-client.json");
  writeFileSync(clientFile, JSON.stringify({ origin: f.host.origin, token: f.host.tokens.owner }), { mode: 0o600 });
  const check = (...args: string[]) => ({ command: process.execPath, args: ["check.mjs", ...args] });
  const init = (args: string[], ...flags: string[]) => exec(process.execPath, [...hostEntryArgs("client-entry"), "--client-config", clientFile,
    "repo", "init", f.source, "--project", "rehearsal", "--check-json", JSON.stringify([check(...args)]), ...flags, "--json"]);
  const refusal = (args: string[], ...flags: string[]) => init(args, ...flags).then(
    () => assert.fail("The host accepted a change that it must refuse"), (error: { stderr?: string }) => String(error.stderr));
  const saved = async () => (await f.host.fetchApi("/projects/rehearsal/team", "owner")).body as { revision: number; team: TeamProject };
  try {
    await init(["--fail"], "--permissions", "off");
    const enrolled = await saved();
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    const running = await waitFor(() => f.get(created.body.id), run => run.members.length > 0, 60000);
    const early = await f.host.fetchApi("/projects/rehearsal/team", "owner",
      { requestId: randomUUID(), revision: enrolled.revision, team: { ...enrolled.team, checks: [check()] } }, {}, "PUT");
    assert.deepEqual([early.status, early.body.code], [409, "project-busy"], JSON.stringify(early.body));
    assert.ok(early.body.error.includes(running.id), `the refusal names the run in the way: ${early.body.error}`);

    await f.settled(running.id);
    const blocked = await waitFor(() => f.get(running.id), run => run.status === "blocked" && run.continuable && run.members.every(member => member.status === "stopped"), 30000);
    assert.equal(blocked.blockCode, "repeated-check-failure");
    assert.match(await refusal([], "--handoff", "off"), /team\.handoff/);
    assert.deepEqual((await saved()).team, enrolled.team, "a refused change leaves the settings alone");

    await init([]);
    const corrected = await saved();
    assert.deepEqual(corrected.team, { ...enrolled.team, checks: [check()] });
    const ready = await f.get(blocked.id);
    assert.equal(ready.events.filter(event => /The owner changed the project's checks\./.test(event.text)).length, 1, JSON.stringify(ready.events.slice(-3)));
  } finally { await f.close(); }
});
