import assert from "node:assert/strict";
import test from "node:test";
import { contextSaveBody } from "../apps/web/src/project-context-save.js";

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
