import assert from "node:assert/strict";
import test from "node:test";
import { CODEX_VERSION_HOLD } from "../packages/host/src/sprites/member-spec.js";
import { git } from "./fixtures/sprite-collect.js";
import { launcherFixture, team } from "./fixtures/sprite-launcher.js";

const owner = { kind: "team-member", runId: team.runId, memberId: team.memberId } as const;
const forks = (calls: { url: string }[]) => calls.filter(call => call.url.endsWith("/fork")).length;

test("a Codex member with Sprites and the golden Codex pin gets a Sprite and a started launch without a runner", async t => {
  const { f, state, member, sprites, launch } = await launcherFixture(t, undefined, { codex: { version: "0.177.0" } });
  await launch();
  assert.equal(member.status, "running");
  assert.ok(member.sprite?.name);
  assert.deepEqual(sprites.operations.store.get(owner), { phase: "started", owner, name: member.sprite.name, provider: "codex" });
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0].sprite?.name, member.sprite.name);
  assert.equal(state.sessions[0].sprite?.dir, "/var/lib/infinite-runner/" + member.memberId);
  assert.deepEqual(state.hosts, []);
  assert.equal(forks(f.calls), 1);
  assert.equal(f.services.size, 0);
  assert.ok(!f.calls.some(call => call.url.includes("/services")));
  assert.ok(!f.streams.some(({ command }) => command.argv.at(-1)?.endsWith("launch.json")));
  assert.ok(f.streams.some(({ command }) => command.argv.at(-1) === ".git/infinite-team-context.json"));
});

test("a Codex member without the golden Codex pin is held, reserves no Sprite and never starts on the host", async t => {
  const { f, state, member, stored, sprites, launch } = await launcherFixture(t, undefined, { codex: {} });
  const before = f.host.ledger.records().length;
  await launch();
  assert.equal(member.status, "queued");
  assert.equal(stored.run.reason, CODEX_VERSION_HOLD);
  assert.equal(forks(f.calls), 0);
  assert.equal(f.host.ledger.records().length, before);
  assert.equal(sprites.operations.store.get(owner), undefined);
  assert.deepEqual(state.sessions, []);
  assert.deepEqual(state.hosts, []);
  assert.equal(member.sprite?.name, undefined);
  f.config.golden = { ...f.config.golden!, codexVersion: "0.177.0" };
  await launch();
  assert.equal(member.status, "running");
  assert.ok(member.sprite?.name);
  assert.equal(sprites.operations.store.get(owner)?.phase, "started");
  assert.deepEqual(state.hosts, []);
});

test("a Codex member without Sprites launches on the host as before", async t => {
  const { f, state, member, services, launch } = await launcherFixture(t, undefined, { codex: { version: "0.177.0" } });
  delete services.sprites;
  git(member.cwd, "init", "-q");
  await launch();
  assert.equal(member.status, "running");
  assert.equal(member.sprite, undefined);
  assert.deepEqual(state.hosts, ["codex"]);
  assert.deepEqual(state.sessions, [{}]);
  assert.equal(state.requests.length, 1);
  const [request, assignment, cwd, profile, , , header] = state.requests[0] as [Record<string, unknown>, unknown, string, unknown, unknown, unknown, unknown];
  assert.deepEqual({ provider: request.provider, title: request.title, prompt: request.prompt, projectId: request.projectId },
    { provider: "codex", title: member.title, prompt: member.prompt, projectId: "repo" });
  assert.equal(request.requestId, member.sessionId);
  assert.equal(cwd, member.cwd);
  assert.equal(profile, member.modelProfile);
  assert.equal(header, undefined);
  assert.equal((assignment as { memberId: string }).memberId, member.memberId);
  assert.equal(forks(f.calls), 0);
});
