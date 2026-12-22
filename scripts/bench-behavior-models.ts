import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { BehaviorCheckResult, BehaviorModel, BehaviorPredicate, BehaviorValue } from "@infinite/remote";
import { checkBehaviorModel, validateBehaviorDefinition } from "../packages/host/src/behavior-checker.js";

export type Checker = typeof checkBehaviorModel;
type Options = NonNullable<Parameters<Checker>[1]>;
type Observation = Omit<BehaviorCheckResult, "checkedAt">;

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function publication(file: string) {
  const url = new URL(`../verification/understanding-refresh/${file}`, import.meta.url);
  return freeze(validateBehaviorDefinition(JSON.parse(readFileSync(url, "utf8"))));
}

const published = publication("definition.json");
const broken = publication("negative-control/definition.json").current;
export const small = published.current;

export function randomSequence(seed: number) {
  let x = seed;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

export function large(seed: number, tiedViolation = false): BehaviorModel {
  const model = structuredClone(small);
  const random = randomSequence(seed);
  const domains: BehaviorValue[][] = [[0, "0"], [false, true], ["edited", 'a,"b'], [0, 1]];
  const edits: BehaviorPredicate[] = [];
  const waiting = "waiting_context_b";
  for (let i = 0; i < 9; i++) {
    const id = i === 0 ? "constructor" : i === 1 ? "toString" : `edit.${i}`;
    const domain = domains[Math.floor(random() * domains.length)];
    model.variables.push({ id, domain, initial: domain[0] });
    const done: BehaviorPredicate = { op: "eq", left: { variable: id }, right: { value: domain[1] } };
    const args: BehaviorPredicate[] = [{ op: "not", arg: done }];
    if ((i === 4 || i === 7) && random() < 0.7) args.push(edits[Math.floor(random() * i)]);
    edits.push(done);
    const at = Math.floor(random() * (model.transitions.length + 1));
    model.transitions.splice(at, 0, {
      id: `record.${id}`, from: waiting, to: waiting, actor: "editor", event: "change", label: id,
      guard: { op: "and", args }, effects: { [id]: { value: domain[1] } }, evidence: [],
    });
  }
  if (tiedViolation) {
    model.properties.push({
      ...model.properties[0], id: "no_joint_edits", states: [waiting],
      predicate: { op: "not", arg: { op: "and", args: edits.slice(0, 3) } },
    });
  }
  return freeze(model);
}

export function observe({ checkedAt, ...result }: BehaviorCheckResult): Observation {
  assert.equal(new Date(checkedAt).toISOString(), checkedAt);
  return result;
}

export async function qualify(checkers: Checker[], seeds: number[]) {
  async function compare(model: BehaviorModel, options: Options = {}) {
    const expected = observe(await checkBehaviorModel(model, options));
    assert.doesNotMatch(expected.message, /time limit reached/);
    for (const check of checkers) assert.deepEqual(observe(await check(model, options)), expected);
    return expected;
  }
  const current = await compare(small);
  assert.equal(current.status, "passed");
  assert.equal((await compare(published.planned!)).status, "passed");
  const negative = await compare(broken);
  assert.equal(negative.status, "counterexample");
  for (const maxTraceSteps of [1, 2, 3]) {
    const bounded = await compare(broken, { maxTraceSteps });
    assert.ok(bounded.properties.some(p => p.traceTruncated && p.trace.length === maxTraceSteps));
  }
  assert.match((await compare(small, { maxStates: 1 })).message, /state limit reached/);
  assert.match((await compare(small, { maxTransitions: 1 })).message, /transition limit reached/);
  const branching = large(seeds[0], true);
  const tie = await compare(branching);
  assert.equal(tie.properties.at(-1)?.status, "failed");
  const limited = await compare(branching, { maxTransitions: 256, maxTraceSteps: 3 });
  assert.match(limited.message, /transition limit reached/);
  const expected = [];
  for (const seed of seeds) {
    const result = await compare(large(seed));
    assert.equal(result.status, "passed");
    assert.equal(result.exhaustive, true);
    assert.ok(result.exploredStates > 3_000);
    expected.push({ seed, small: current, large: result });
  }
  return { expected, negative, tie, limited };
}

export async function interruptionProbe(check: Checker, model: BehaviorModel) {
  const controller = new AbortController();
  const start = performance.now();
  setImmediate(() => controller.abort());
  const cancelled = await check(model, { signal: controller.signal });
  const abortMs = performance.now() - start;
  assert.match(cancelled.message, /aborted/);
  assert.equal(cancelled.exploredTransitions, 256);
  const before = performance.now();
  const deadline = await check(model, { timeoutMs: 1 });
  const deadlineMs = performance.now() - before;
  assert.match(deadline.message, /time limit reached/);
  for (const result of [cancelled, deadline]) {
    assert.equal(result.status, "inconclusive");
    assert.equal(result.exhaustive, false);
  }
  return { abortMs, abortTransitions: cancelled.exploredTransitions, deadlineMs, deadlineTransitions: deadline.exploredTransitions };
}
