import assert from "node:assert/strict";
import test from "node:test";
import { createFeedAppearance, type FeedAppearance } from "../apps/mobile/src/features/feed/appearance.ts";

type Fault = "lose choice" | "false receipt" | "drop notification";

function simulate(seed: number, fault?: Fault) {
  let state = seed;
  const random = (length: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * length);
  };
  const choices: FeedAppearance[] = ["auto", "light", "dark"];
  let disk: string | null = null;
  let durable: FeedAppearance = "auto";
  let expected: FeedAppearance = "auto";
  let saved = true;
  let writeError = false;
  let readError = false;
  const storage = {
    getItem() {
      if (readError) throw new Error("Read failed");
      return disk;
    },
    setItem(_key: string, value: string) {
      if (writeError) {
        if (fault === "false receipt") return;
        throw new Error("Write failed");
      }
      disk = fault === "lose choice" ? null : value;
    },
  };
  let store = createFeedAppearance(storage);
  let displayed = store.snapshot();
  const listen = () => store.subscribe(() => {
    if (fault !== "drop notification") displayed = store.snapshot();
  });
  let unsubscribe = listen();

  for (let step = 0; step < 320; step++) {
    const op = random(9);
    if (op < 3) {
      if (op === 0) {
        disk = "unknown";
        durable = "auto";
      }
      readError = op === 1;
      unsubscribe();
      store = createFeedAppearance(storage);
      expected = readError ? "auto" : durable;
      saved = !readError;
      displayed = store.snapshot();
      unsubscribe = listen();
    } else {
      writeError = op === 3;
      const choice = choices[random(choices.length)]!;
      if (choice !== expected || !saved) {
        expected = choice;
        saved = !writeError;
        if (saved) durable = choice;
      }
      store.select(choice);
    }
    assert.equal(store.snapshot().choice, expected, `restores the saved choice at ${step}`);
    assert.equal(store.snapshot().saved, saved, `reports storage failures at ${step}`);
    assert.deepEqual(displayed, store.snapshot(), `updates mounted screens at ${step}`);
  }
  unsubscribe();
}

test("Feed appearance survives restarts and reports storage failures without losing the current selection", t => {
  const seed = 20261222;
  t.diagnostic(`seed=${seed}`);
  simulate(seed);
  for (const [fault, invariant] of [
    ["lose choice", /restores the saved choice/],
    ["false receipt", /reports storage failures/],
    ["drop notification", /updates mounted screens/],
  ] as const) assert.throws(() => simulate(seed, fault), invariant);
});
