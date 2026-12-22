import assert from "node:assert/strict";
import test from "node:test";
import { SAVE_AGAIN, contextSaveBody, refusedSaveMessage } from "../apps/web/src/project-context-save.js";

test("no save body exists before a read has loaded", () => {
  assert.equal(contextSaveBody(undefined, "New"), undefined);
});

test("a read without a binding ID cannot be saved", () => {
  assert.equal(contextSaveBody({ version: 2, text: "", binding: "review-required" }, "New"), undefined);
});

test("the save body carries the version and binding ID of the read", () => {
  assert.deepEqual(contextSaveBody({ version: 3, text: "Old", bindingId: "binding-a" }, "New"), {
    text: "New",
    expectedVersion: 3,
    expectedBindingId: "binding-a",
  });
});

test("a verified replacement read saves against its own binding ID", () => {
  const body = contextSaveBody({ version: 1, text: "", binding: "review-required", bindingId: "binding-b" }, "Fresh");
  assert.equal(body?.expectedVersion, 1);
  assert.equal(body?.expectedBindingId, "binding-b");
});

const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });
const changed = "The repository binding changed since this editor opened. Reload before saving.";

test("a refused save whose reload shows the same version and binding ID asks the owner to save again", async () => {
  const body = { text: "Mine", expectedVersion: 3, expectedBindingId: "binding-a" };
  assert.equal(await refusedSaveMessage(refusal(409, changed), body, async () => ({ version: 3, text: "Old", bindingId: "binding-a" })), SAVE_AGAIN);
});

test("a refused save keeps the host's reason when the reload shows another binding, another version or no answer", async () => {
  const body = { text: "Mine", expectedVersion: 3, expectedBindingId: "binding-a" };
  assert.equal(await refusedSaveMessage(refusal(409, changed), body, async () => ({ version: 3, text: "", binding: "review-required", bindingId: "binding-b" })), changed);
  assert.equal(await refusedSaveMessage(refusal(409, changed), body, async () => ({ version: 3, text: "", binding: "review-required" })), changed);
  const newer = "Context changed on another device. Reload before saving.";
  assert.equal(await refusedSaveMessage(refusal(409, newer), body, async () => ({ version: 4, text: "Theirs", bindingId: "binding-a" })), newer);
  assert.equal(await refusedSaveMessage(refusal(409, changed), body, async () => { throw new Error("The host did not respond."); }), changed);
  let reloads = 0;
  const denied = "Workspace enrollment could not be verified. Retry after the repository binding is repaired.";
  assert.equal(await refusedSaveMessage(refusal(403, denied), body, async () => { reloads++; return { version: 3, text: "Old", bindingId: "binding-a" }; }), denied);
  assert.equal(reloads, 0, "only a conflict reloads the context");
});
