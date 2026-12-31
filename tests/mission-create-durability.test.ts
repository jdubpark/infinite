import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { waitFor } from "./helpers.js";
import { missionHarness, scriptedMissionHarness } from "./mission-harness.js";
import type { Mission, MissionOrigin } from "../packages/host/src/mission-types.js";
import { TeamError } from "../packages/host/src/teams.js";
import { SealedDirectorySyncError } from "../packages/host/src/vault.js";

test("mission create rolls back in-memory state and replay entries when save fails before rename", { timeout: 60000 }, async () => {
  const h = missionHarness();
  const { missions } = h.open();
  const missionsDir = join(h.state, "missions");
  const request = h.create("Verify create rollback when persistence fails");
  const original = { ...request, groupId: "original-group" };
  const origin: MissionOrigin = {
    kind: "intake",
    issueId: request.requestId,
    identifier: "TEST-1",
    url: "https://example.invalid/issues/TEST-1",
    rule: "label intake",
  };
  let notifications = 0;
  missions.onChange(() => { notifications += 1; });
  try {
    chmodSync(missionsDir, 0o000);
    await assert.rejects(() => missions.create(request, original, origin));
    assert.equal(missions.peek(request.requestId), undefined, "failed create on an inaccessible directory must not leave an in-memory mission");
    assert.equal(missions.replayCreate(request), undefined, "failed create on an inaccessible directory must not register replay state");
    assert.equal(missions.replayCreate(original), undefined);
    assert.equal(notifications, 0);
    chmodSync(missionsDir, 0o700);

    rmSync(missionsDir, { recursive: true, force: true });
    writeFileSync(missionsDir, "temporary filesystem blocker");

    await assert.rejects(() => missions.create(request, original, origin));

    assert.equal(missions.peek(request.requestId), undefined, "failed create must not leave an in-memory mission");
    assert.deepEqual(missions.list().map(item => item.id), [], "failed create must not appear in mission listings");
    assert.equal(missions.replayCreate(request), undefined, "failed create must not register request replay state");
    assert.equal(missions.replayCreate(original), undefined, "failed create must not register original-input replay state");
    assert.equal(notifications, 0, "failed create must not notify listeners");

    rmSync(missionsDir, { force: true });
    mkdirSync(missionsDir, { recursive: true, mode: 0o700 });

    const created = await missions.create(request, original, origin);
    assert.equal(created.id, request.requestId);
    assert.equal(existsSync(join(missionsDir, `${request.requestId}.sealed`)), true, "retry after storage recovery must write the sealed mission");
    assert.equal(missions.replayCreate(request)?.id, request.requestId);
    assert.equal(missions.replayCreate(original)?.id, request.requestId);
    assert.ok(notifications >= 1);

    h.shut();
    const reopened = h.open();
    assert.equal(reopened.missions.peek(request.requestId)?.id, request.requestId);
  } finally {
    if (existsSync(missionsDir)) {
      try { chmodSync(missionsDir, 0o700); } catch {}
    }
    rmSync(missionsDir, { recursive: true, force: true });
    mkdirSync(missionsDir, { recursive: true, mode: 0o700 });
    await h.close();
  }
});

test("mission create retains published request identity if parent directory sync fails after rename", { timeout: 60000 }, async () => {
  const h = missionHarness();
  const { missions } = h.open();
  const missionsDir = join(h.state, "missions");
  const request = h.create("Original objective published before dir sync");
  const fsModule = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalOpenSync = fsModule.openSync;
  let failDirSync = true;
  fsModule.openSync = ((...args: Parameters<typeof fsModule.openSync>) => {
    if (failDirSync && String(args[0]) === missionsDir && args[1] === "r") {
      throw Object.assign(new Error("EIO: injected post-rename dir sync failure"), { code: "EIO" });
    }
    return originalOpenSync(...args);
  }) as typeof fsModule.openSync;
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => missions.create(request),
      (error: unknown) => error instanceof SealedDirectorySyncError && (error as NodeJS.ErrnoException).code === "EIO",
    );
    assert.equal(existsSync(join(missionsDir, `${request.requestId}.sealed`)), true, "the renamed sealed mission exists on disk");
    await assert.rejects(
      () => missions.create(request),
      (error: unknown) => error instanceof SealedDirectorySyncError && (error as NodeJS.ErrnoException).code === "EIO",
      "matching retry must not acknowledge while directory sync still fails",
    );
    await assert.rejects(
      () => missions.create({ ...request, objective: "Conflicting objective reusing the request ID" }),
      (error: unknown) => error instanceof TeamError && error.status === 409 && error.code === "request-conflict",
    );
    failDirSync = false;
    const recovered = await missions.create(request);
    assert.equal(recovered.objective, request.objective);
    assert.equal(missions.replayCreate(request)?.objective, request.objective);
  } finally {
    failDirSync = false;
    fsModule.openSync = originalOpenSync;
    syncBuiltinESMExports();
    await h.close();
  }
});

test("a mission control that could not be saved changes nothing, and its retry confirms it only once it is saved", { timeout: 60000 }, async () => {
  const h = scriptedMissionHarness(), directory = join(h.config.stateDir, "missions"), aside = `${directory}-aside`;
  const reopen = () => h.restart({ start: false });
  try {
    const { id, deadlineAt } = await h.create("Write the guide");
    await h.report(1, { kind: "question", question: "Which format?", options: ["Short", "Long"] });
    await waitFor(async () => h.missions.get(id), mission => mission.status === "needs-input");
    const decisionId = h.missions.get(id).decisions[0]!.id;
    type Body = { requestId: string; revision: number };
    const controls: [string, (body: Body) => Promise<Mission>, (mission: Mission) => unknown, unknown][] = [
      ["answer", body => h.missions.answer(id, decisionId, { ...body, text: "Short" }), mission => mission.decisions.map(item => item.answer), ["Short"]],
      ["steer", body => h.missions.steer(id, { ...body, text: "Check the links" }), mission => mission.steering.map(item => item.text), ["Check the links"]],
      ["extend", body => h.missions.extend(id, { ...body, minutes: 15 }), mission => Date.parse(mission.deadlineAt) - Date.parse(deadlineAt), 15 * 60000],
      ["pause", body => h.missions.pause(id, body), mission => mission.status, "paused"],
      ["resume", body => h.missions.resume(id, body), mission => mission.status, "planning"],
      ["cancel", body => h.missions.cancel(id, body), mission => mission.status, "cancelled"],
    ];
    for (const [name, send, read, expected] of controls) {
      await reopen();
      const before = h.missions.get(id), body = { requestId: randomUUID(), revision: before.revision };
      renameSync(directory, aside);
      writeFileSync(directory, "temporary filesystem blocker");
      await assert.rejects(send(body), name);
      assert.equal(h.missions.lookupOperation(id, body.requestId).found, false, `${name}: the lookup does not report an action that was not saved`);
      assert.deepEqual(h.missions.get(id), before, `${name}: the mission stays as it was`);
      await assert.rejects(send(body), `${name}: a retry is not confirmed while nothing can be saved`);
      rmSync(directory);
      renameSync(aside, directory);
      assert.deepEqual(read(await send(body)), expected, name);
      await reopen();
      assert.deepEqual(read(h.missions.get(id)), expected, `${name} survives a restart once the retry confirmed it`);
      const lookup = h.missions.lookupOperation(id, body.requestId);
      assert.equal(lookup.found && lookup.state, "applied", name);
    }
  } finally { await h.close(); }
});

test("a mission control whose directory sync failed is applied, and its retry is confirmed only after a sync", { timeout: 60000 }, async () => {
  const h = scriptedMissionHarness(), directory = join(h.config.stateDir, "missions");
  const fsModule = createRequire(import.meta.url)("node:fs") as typeof import("node:fs"), originalOpenSync = fsModule.openSync;
  let failures = 0;
  fsModule.openSync = ((...args: Parameters<typeof fsModule.openSync>) => {
    if (failures && String(args[0]) === directory && args[1] === "r") {
      failures--;
      throw Object.assign(new Error("EIO: injected directory sync failure"), { code: "EIO" });
    }
    return originalOpenSync(...args);
  }) as typeof fsModule.openSync;
  syncBuiltinESMExports();
  try {
    const { id, deadlineAt } = await h.create("Write the guide");
    await h.report(1, { kind: "question", question: "Which format?", options: ["Short", "Long"] });
    const asked = await waitFor(async () => h.missions.get(id), mission => mission.status === "needs-input");
    const unsynced = (error: unknown) => error instanceof SealedDirectorySyncError;
    const state = () => { const { deadlineAt: now, status, revision } = h.missions.get(id); return [(Date.parse(now) - Date.parse(deadlineAt)) / 60000, status, revision - asked.revision]; };
    failures = 1;
    await assert.rejects(h.missions.extend(id, { requestId: randomUUID(), revision: asked.revision, minutes: 15 }), unsynced);
    await new Promise(done => setTimeout(done, 1200));
    assert.deepEqual(state(), [15, "needs-input", 1], "the running mission goes on with the change");
    await h.restart({ start: false });
    const body = { requestId: randomUUID(), revision: asked.revision + 1, minutes: 10 };
    failures = 2;
    await assert.rejects(h.missions.extend(id, body), unsynced);
    assert.equal(h.missions.lookupOperation(id, body.requestId).found, true);
    assert.deepEqual(state(), [25, "needs-input", 2]);
    await assert.rejects(h.missions.extend(id, body), unsynced, "a retry is not confirmed while the directory sync still fails");
    await h.missions.extend(id, body);
    await h.restart({ start: false });
    assert.deepEqual(state(), [25, "needs-input", 2], "the retries do not extend the deadline again");
  } finally {
    fsModule.openSync = originalOpenSync;
    syncBuiltinESMExports();
    await h.close();
  }
});

test("a mission control that could not be saved does not block the mission", { timeout: 60000 }, async () => {
  const h = scriptedMissionHarness(), directory = join(h.config.stateDir, "missions"), aside = `${directory}-aside`;
  try {
    const { id } = await h.create("Write the guide");
    await h.report(1, { kind: "question", question: "Which format?", options: ["Short", "Long"] });
    const asked = await waitFor(async () => h.missions.get(id), mission => mission.status === "needs-input");
    renameSync(directory, aside);
    writeFileSync(directory, "temporary filesystem blocker");
    await assert.rejects(h.missions.pause(id, { requestId: randomUUID(), revision: asked.revision }));
    await new Promise(done => setTimeout(done, 1200));
    rmSync(directory);
    renameSync(aside, directory);
    const later = h.missions.get(id);
    assert.deepEqual([later.status, later.revision], ["needs-input", asked.revision]);
  } finally { await h.close(); }
});
