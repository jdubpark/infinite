import test from "node:test";
import assert from "node:assert/strict";
import {
  CONTEXT_LIMIT, NO_STARTING_CONTEXT, SAVE_AGAIN, beginSave, canSave, checkBeforeSave, conflictLoaded, conflictMessage, conflictUnavailable, edit, isDirty, keepMine,
  openEditor, refusalMessage, remaining, saveRefused, startingContext, takeLatest,
} from "../apps/mobile/src/features/session/contextModel.ts";
import { REFRESH_UNAVAILABLE, canRefresh, refreshErrorMessage, refreshLabel } from "../apps/mobile/src/features/create/sourceRefresh.ts";

const base = { version: 3, text: "Use pnpm.", bindingId: "binding-a" };

test("the starting context falls back to the web's wording when the session had none", () => {
  assert.equal(startingContext(""), NO_STARTING_CONTEXT);
  assert.equal(startingContext("  \n"), NO_STARTING_CONTEXT);
  assert.equal(startingContext("Use pnpm."), "Use pnpm.");
});

test("an unchanged editor is clean and cannot save; an edit makes it dirty and saveable while online", () => {
  const opened = openEditor(base);
  assert.equal(isDirty(opened), false);
  assert.equal(canSave(opened, true), false);
  const changed = edit(opened, "Use pnpm and Node 24.");
  assert.equal(isDirty(changed), true);
  assert.equal(canSave(changed, true), true);
  assert.equal(canSave(changed, false), false);
  assert.equal(isDirty(edit(changed, base.text)), false);
});

test("an edit is capped at the host's limit", () => {
  const long = edit(openEditor(base), "x".repeat(CONTEXT_LIMIT + 50));
  assert.equal(long.draft.length, CONTEXT_LIMIT);
  assert.equal(remaining(long), 0);
});

test("a save sends the draft with the version the editor opened from and blocks a second save", () => {
  const { state, body } = beginSave(edit(openEditor(base), "New text"));
  assert.deepEqual(body, { text: "New text", expectedVersion: 3, expectedBindingId: "binding-a" });
  assert.equal(state.saving, true);
  assert.equal(canSave(state, true), false);
});

test("a version conflict keeps the owner's edit and offers the newer text instead of failing", () => {
  const saving = beginSave(edit(openEditor(base), "Mine")).state;
  const refused = saveRefused(saving, { status: 409, message: "Context changed on another device. Reload before saving." });
  assert.equal(refused.saving, false);
  assert.equal(refused.draft, "Mine");
  assert.equal(refused.conflict, "loading");
  assert.equal(canSave(refused, true), false);
  assert.match(conflictMessage(refused.conflict)!, /Loading the current version/);

  const latest = { version: 4, text: "Theirs", bindingId: "binding-a" };
  const loaded = conflictLoaded(refused, latest);
  assert.match(conflictMessage(loaded.conflict)!, /version 4/);
  assert.match(conflictMessage(loaded.conflict)!, /Your edit is still here/);

  const theirs = takeLatest(loaded);
  assert.deepEqual(theirs.base, latest);
  assert.equal(theirs.draft, "Theirs");
  assert.equal(theirs.conflict, undefined);
  assert.equal(isDirty(theirs), false);

  const mine = keepMine(loaded);
  assert.equal(mine.draft, "Mine");
  assert.equal(mine.conflict, undefined);
  assert.deepEqual(beginSave(mine).body, { text: "Mine", expectedVersion: 4, expectedBindingId: "binding-a" });
});

test("resolving a conflict before the newer text arrives changes nothing", () => {
  const pending = saveRefused(beginSave(edit(openEditor(base), "Mine")).state, { status: 409, message: "" });
  assert.equal(takeLatest(pending), pending);
  assert.equal(keepMine(pending), pending);
  const failed = conflictUnavailable(pending, "Machine request failed.");
  assert.equal(failed.conflict, undefined);
  assert.equal(failed.draft, "Mine");
  assert.match(failed.error!, /current version could not be loaded/);
});

test("other refusals keep the edit and show the host's reason or the relay refusal", () => {
  const saving = beginSave(edit(openEditor(base), "Mine")).state;
  const denied = saveRefused(saving, { status: 403, code: "remote-endpoint-denied", message: "This endpoint is unavailable through remote machine access" });
  assert.equal(denied.error, "This host does not allow editing context over remote access.");
  assert.equal(denied.draft, "Mine");
  assert.equal(denied.conflict, undefined);
  const binding = "Workspace enrollment could not be verified. Retry after the repository binding is repaired.";
  assert.equal(refusalMessage({ status: 403, message: binding }), binding);
  assert.equal(refusalMessage({ status: 500, message: "" }), "Could not save project context.");
  assert.equal(edit(denied, "Mine!").error, undefined);
});

test("source refresh is offered only for GitHub-sourced projects, with the web's labels", () => {
  assert.equal(canRefresh({ mode: "github" }), true);
  assert.equal(canRefresh({ mode: "laptop" }), false);
  assert.equal(canRefresh(undefined), false);
  assert.equal(refreshLabel(false), "Refresh from GitHub");
  assert.equal(refreshLabel(true), "Refreshing…");
});

test("a relay refusal reads as not available yet, and every host refusal keeps the host's own text", () => {
  assert.equal(refreshErrorMessage({ status: 403, code: "remote-endpoint-denied", message: "This endpoint is unavailable through remote machine access" }), REFRESH_UNAVAILABLE);
  assert.equal(refreshErrorMessage({ status: 404, code: "route-not-found", message: "Endpoint not found" }), REFRESH_UNAVAILABLE);
  assert.equal(refreshErrorMessage({ status: 409, code: "not-github", message: "This project follows the laptop, not GitHub." }), "This project follows the laptop, not GitHub.");
  assert.equal(refreshErrorMessage({ status: 404, code: "Unknown project", message: "Unknown project" }), "Unknown project");
  assert.equal(refreshErrorMessage({ status: 403, code: "forbidden", message: "Owner access required" }), "Owner access required");
  assert.equal(refreshErrorMessage({ message: "Machine request failed." }), "Machine request failed.");
});

test("a repository change invalidates a draft even at the same version and on conflict reload", () => {
  const saving = beginSave(edit(openEditor(base), "Only for A")).state;
  const review = { version: 3, text: "", binding: "review-required" as const, bindingId: "binding-b" };
  assert.equal(checkBeforeSave(saving, base).saving, true);
  const newer = { version: 4, text: "New text", bindingId: "binding-a" };
  assert.deepEqual(checkBeforeSave(saving, newer).conflict, newer);
  for (const blocked of [checkBeforeSave(saving, review), conflictLoaded(saveRefused(saving, { status: 409, message: "" }), review)]) {
    assert.equal(blocked.saving, false);
    assert.equal(blocked.draft, "Only for A");
    assert.equal(blocked.conflict, undefined);
    assert.equal(canSave(keepMine(blocked), true), false);
    assert.equal(canSave(edit(blocked, "Changed"), true), false);
    assert.equal(canSave(conflictLoaded(blocked, newer), true), false);
  }
  assert.equal(canSave(edit(openEditor(review), "New"), true), false);
  assert.equal(canSave(edit(openEditor(newer), "New"), true), true);
});

test("a changed binding ID invalidates the draft at the same version, and a context without an ID cannot be saved", () => {
  const saving = beginSave(edit(openEditor(base), "Only for A")).state;
  const repointed = { version: 3, text: "Use pnpm.", bindingId: "binding-b" };
  const checked = checkBeforeSave(saving, repointed);
  assert.equal(checked.saving, false);
  assert.equal(checked.invalidated, true);
  assert.equal(checked.conflict, undefined);
  assert.equal(checked.draft, "Only for A");
  assert.equal(canSave(keepMine(checked), true), false);

  const reloaded = conflictLoaded(saveRefused(saving, { status: 409, message: "The repository binding changed since this editor opened. Reload before saving." }), { version: 4, text: "B", bindingId: "binding-b" });
  assert.equal(reloaded.invalidated, true);
  assert.equal(reloaded.conflict, undefined);
  assert.equal(reloaded.draft, "Only for A");

  assert.equal(canSave(edit(openEditor({ version: 3, text: "x" }), "y"), true), false);
});

test("a refused save whose reload shows the same version and binding ID keeps the draft and offers a retry", () => {
  const saving = beginSave(edit(openEditor(base), "Mine")).state;
  const refused = saveRefused(saving, { status: 409, message: "The repository binding changed since this editor opened. Reload before saving." });
  const retry = conflictLoaded(refused, { ...base });
  assert.equal(retry.conflict, undefined, "an unchanged version is not another device's save");
  assert.equal(retry.draft, "Mine");
  assert.equal(retry.error, SAVE_AGAIN);
  assert.equal(canSave(retry, true), true);
  assert.deepEqual(beginSave(retry).body, { text: "Mine", expectedVersion: 3, expectedBindingId: "binding-a" });

  const moved = conflictLoaded(refused, { ...base, bindingId: "binding-b" });
  assert.equal(moved.invalidated, true, "a changed binding ID still invalidates the draft");
  assert.equal(canSave(moved, true), false);
});
