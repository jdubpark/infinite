import assert from "node:assert/strict";
import test from "node:test";
import {
  REENROLLED_MESSAGE,
  canEditContext,
  contextSaveBody,
  contextSaveError,
  type SharedContext,
} from "../apps/web/src/context-save.js";

class StatusError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

test("editing needs a binding ID from the load", () => {
  assert.equal(canEditContext({ version: 0, text: "" }), false);
  assert.equal(canEditContext({ version: 2, text: "x" }), false);
  assert.equal(canEditContext({ version: 2, text: "x", bindingId: "" }), false);
  assert.equal(canEditContext({ version: 2, text: "x", bindingId: "b1" }), true);
  assert.equal(canEditContext({ version: 2, text: "x", binding: "review-required", bindingId: "b1" }), true);
});

test("the save body carries the version and binding ID captured at load", () => {
  const loaded: SharedContext & { bindingId: string } = { version: 3, text: "old", bindingId: "b1" };
  assert.deepEqual(contextSaveBody({ ...loaded, text: "draft" }), { text: "draft", expectedVersion: 3, expectedBindingId: "b1" });
});

test("a binding refusal shows the re-enrolled message and other errors keep the host message", () => {
  assert.equal(contextSaveError(new StatusError("host text", 409, "context-binding-changed")), REENROLLED_MESSAGE);
  assert.equal(
    contextSaveError(new StatusError("Context changed on another device. Reload before saving.", 409)),
    "Context changed on another device. Reload before saving.",
  );
  assert.equal(contextSaveError(new StatusError("Enrollment is not verified.", 403)), "Enrollment is not verified.");
});
