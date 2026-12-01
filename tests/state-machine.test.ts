import test from "node:test";
import assert from "node:assert/strict";
import {
  defineStateMachine,
  IllegalStateTransitionError,
  workerLifecycle,
} from "../packages/host/src/state-machine.js";

test("defineStateMachine enforces edges, freezes metadata, and rejects unknown targets", () => {
  type Phase = "init" | "active" | "done";
  const machine = defineStateMachine<Phase>({
    name: "SamplePhase",
    transitions: {
      init: ["active", "done"],
      active: ["active", "done"],
      done: [],
    },
  });

  assert.equal(machine.name, "SamplePhase");
  assert.deepEqual(machine.states, ["init", "active", "done"]);
  assert.equal(Object.isFrozen(machine.states), true);

  assert.equal(machine.may("init", "active"), true);
  assert.equal(machine.may("done", "init"), false);
  assert.equal(machine.transition("init", "active"), "active");
  assert.equal(machine.transition("active", "active"), "active");

  assert.equal(machine.isTerminal("init"), false);
  assert.equal(machine.isTerminal("active"), false);
  assert.equal(machine.isTerminal("done"), true);

  assert.deepEqual(machine.sources("init"), []);
  assert.deepEqual(machine.sources("active"), ["init", "active"]);
  assert.deepEqual(machine.sources("done"), ["init", "active"]);
  assert.equal(Object.isFrozen(machine.sources("done")), true);

  assert.throws(
    () => machine.transition("done", "active"),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error instanceof IllegalStateTransitionError);
      assert.equal(error.name, "IllegalStateTransitionError");
      assert.equal(error.machine, "SamplePhase");
      assert.equal(error.from, "done");
      assert.equal(error.to, "active");
      assert.equal(error.message, "SamplePhase may not transition from done to active");
      return true;
    },
  );

  assert.throws(
    () =>
      defineStateMachine<"a" | "b">({
        name: "Broken",
        transitions: {
          a: ["c" as "b"],
          b: [],
        },
      }),
    /unknown target state "c"/,
  );
});

test("workerLifecycle permits valid transitions and refuses invalid ones", () => {
  assert.equal(workerLifecycle.transition("starting", "running"), "running");
  assert.equal(workerLifecycle.transition("starting", "exited"), "exited");
  assert.equal(workerLifecycle.transition("starting", "recording-error"), "recording-error");
  assert.equal(workerLifecycle.transition("running", "running"), "running");
  assert.equal(workerLifecycle.transition("running", "exited"), "exited");
  assert.equal(workerLifecycle.transition("running", "recording-error"), "recording-error");
  assert.equal(workerLifecycle.transition("exited", "recording-error"), "recording-error");

  assert.equal(workerLifecycle.isTerminal("starting"), false);
  assert.equal(workerLifecycle.isTerminal("running"), false);
  assert.equal(workerLifecycle.isTerminal("exited"), false);
  assert.equal(workerLifecycle.isTerminal("recording-error"), true);

  assert.deepEqual(workerLifecycle.sources("starting"), []);
  assert.deepEqual(workerLifecycle.sources("running"), ["starting", "running"]);
  assert.deepEqual(workerLifecycle.sources("exited"), ["starting", "running"]);
  assert.deepEqual(workerLifecycle.sources("recording-error"), ["starting", "running", "exited"]);

  assert.throws(
    () => workerLifecycle.transition("exited", "running"),
    (error: unknown) => error instanceof IllegalStateTransitionError && error.from === "exited" && error.to === "running",
  );
  assert.throws(
    () => workerLifecycle.transition("recording-error", "exited"),
    (error: unknown) => error instanceof IllegalStateTransitionError && error.from === "recording-error" && error.to === "exited",
  );
  assert.throws(
    () => workerLifecycle.transition("recording-error", "running"),
    IllegalStateTransitionError,
  );
});
