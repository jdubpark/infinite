import assert from "node:assert/strict";
import test from "node:test";
import { HttpError, type ClientApi } from "../packages/host/src/client-api.js";
import { readSwarm } from "../packages/host/src/swarm-cli.js";
import { homeFrame } from "../packages/host/src/swarm-render.js";
import { swarmHome } from "../packages/host/src/swarm-view.js";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const OWNER = { role: "owner" } as Parameters<typeof readSwarm>[1];

function hostWith(routines: () => Promise<unknown>): ClientApi {
  const reads: Record<string, unknown> = { "/sessions": { sessions: [] }, "/teams?view=list": { teams: [] }, "/missions": { missions: [] }, "/goals": { goals: [] }, "/machine/resources": {} };
  return {
    json: async <T>(path: string) => (path === "/routines" ? routines() : path in reads ? reads[path] : Promise.reject(new Error(`unexpected read ${path}`))) as Promise<T>,
    request: async () => { throw new Error("no raw requests"); },
  };
}

test("a host that refuses the routine list still draws the swarm and says routines are not shared", async () => {
  for (const status of [403, 404]) {
    const snapshot = await readSwarm(hostWith(() => Promise.reject(new HttpError(status, "Denied", "remote-endpoint-denied"))), OWNER, undefined, NOW);
    assert.equal(snapshot.routines, null);
    const frame = homeFrame(snapshot, swarmHome(snapshot, NOW), { width: 100, color: "none", now: NOW }).join("\n");
    assert.match(frame, /Routines\s+not shared by this host over this connection/);
  }
});

test("other routine read failures still fail the refresh", async () => {
  await assert.rejects(readSwarm(hostWith(() => Promise.reject(new HttpError(503, "Busy"))), OWNER, undefined, NOW), HttpError);
  await assert.rejects(readSwarm(hostWith(() => Promise.reject(new Error("socket closed"))), OWNER, undefined, NOW), /socket closed/);
});

test("a shared routine list draws its routines without the note", async () => {
  const snapshot = await readSwarm(hostWith(async () => ({ routines: [] })), OWNER, undefined, NOW);
  assert.deepEqual(snapshot.routines, []);
  assert.doesNotMatch(homeFrame(snapshot, swarmHome(snapshot, NOW), { width: 100, color: "none", now: NOW }).join("\n"), /not shared/);
});
