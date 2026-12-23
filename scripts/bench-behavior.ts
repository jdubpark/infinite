import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { type Checker, interruptionProbe, large, observe, qualify, randomSequence, small } from "./bench-behavior-models.js";

const original = readFileSync(new URL("../packages/host/src/behavior-checker.ts", import.meta.url), "utf8");
const variants = {
  baseline: "return canonicalJson({ state: state.state, values: state.values });",
  native: "return JSON.stringify(state);",
  tuple: "return JSON.stringify([state.state, ...Object.values(state.values)]);",
};
type Variant = keyof typeof variants;
type Trial = Awaited<ReturnType<typeof qualify>>["expected"][number];
const names = Object.keys(variants) as Variant[];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function load(variant: Variant): Promise<Checker> {
  assert.ok(Object.hasOwn(variants, variant));
  assert.equal(original.split(variants.baseline).length, 2, "Expected exactly one state key expression");
  const source = original.replace(variants.baseline, variants[variant]);
  const { code } = transformSync(source, { loader: "ts", target: "node22", format: "esm" });
  return (await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`)).checkBehaviorModel;
}

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}

async function measure(variant: Variant, trial: Trial) {
  const check = await load(variant);
  async function run(model: typeof small, expected: Trial["large"]) {
    assert.deepEqual(observe(await check(model)), expected);
    const ms = [];
    const cpuMs = [];
    for (let i = 0; i < 3; i++) {
      const cpu = process.cpuUsage();
      const start = performance.now();
      const result = await check(model);
      ms.push(performance.now() - start);
      const used = process.cpuUsage(cpu);
      cpuMs.push((used.user + used.system) / 1000);
      assert.deepEqual(observe(result), expected);
    }
    const medianMs = median(ms);
    return {
      ms, medianMs, cpuMs, madPct: 100 * median(ms.map(t => Math.abs(t - medianMs))) / medianMs,
      transitionsPerSecond: 1000 * expected.exploredTransitions / medianMs,
    };
  }
  const smallSample = await run(small, trial.small);
  const largeSample = await run(large(trial.seed), trial.large);
  return { small: smallSample, large: largeSample, peakRssKiB: process.resourceUsage().maxRSS };
}

type Sample = Awaited<ReturnType<typeof measure>>;
type Pair = Record<Variant, Sample>;

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

function summary(pairs: Pair[], variant: Variant) {
  const delta = pairs.map(p => 100 * (1 - p[variant].large.medianMs / p.baseline.large.medianMs));
  const gainPct = mean(delta);
  const sdPct = Math.sqrt(delta.reduce((sum, d) => sum + (d - gainPct) ** 2, 0) / (pairs.length - 1));
  const random = randomSequence(487);
  const means = Array.from({ length: 5000 }, () =>
    mean(delta.map(() => delta[Math.floor(random() * delta.length)]))).sort((a, b) => a - b);
  return {
    gainPct, sdPct, paired95Pct: [means[125], means[4874]],
    smallIncreasePct: mean(pairs.map(p => 100 * (p[variant].small.medianMs / p.baseline.small.medianMs - 1))),
    rssIncreasePct: mean(pairs.map(p => 100 * (p[variant].peakRssKiB / p.baseline.peakRssKiB - 1))),
    medianPeakRssKiB: median(pairs.map(p => p[variant].peakRssKiB)),
    smallMedianMs: median(pairs.map(p => p[variant].small.medianMs)),
    largeMedianMs: median(pairs.map(p => p[variant].large.medianMs)),
    largeMedianCpuMs: median(pairs.map(p => median(p[variant].large.cpuMs))),
    largeMedianTransitionsPerSecond: median(pairs.map(p => p[variant].large.transitionsPerSecond)),
    largeMedianMadPct: median(pairs.map(p => p[variant].large.madPct)),
  };
}

async function benchmark() {
  const [phase, count, ...extra] = process.argv.slice(2);
  const pilot = phase === "pilot" && !count;
  const size = pilot ? 4 : Number(count);
  assert.ok(!extra.length && (pilot || (phase === "held-out" && Number.isInteger(size) && size >= 8 && size <= 24)),
    "Usage: node --import tsx scripts/bench-behavior.ts pilot | held-out N (8..24)");
  const seeds = Array.from({ length: size }, (_, i) => (pilot ? 1 : 101) + i);
  console.log(JSON.stringify({
    phase, seeds, node: process.version, platform: process.platform, arch: process.arch, variants,
    checkerSha256: digest(original), primary: "native", targetPct: 25, minimumPct: 10,
    maxRssIncreasePct: 10, maxSmallIncreasePct: 15, warmup: 1, repeats: 3,
  }));
  const checkers = await Promise.all(names.map(load));
  const { expected, negative, tie, limited } = await qualify(checkers, seeds);
  const controls = [expected[0].small, negative, tie, limited].map(result => ({
    hash: result.modelHash, status: result.status, states: result.exploredStates, transitions: result.exploredTransitions,
    traces: result.properties.filter(p => p.trace.length).map(p => p.trace.map(step => step.transitionId)),
  }));
  console.log(JSON.stringify({ equivalent: names, controls }));
  for (const [i, check] of checkers.entries()) {
    console.log(JSON.stringify({ variant: names[i], interruptions: await interruptionProbe(check, large(seeds[0])) }));
  }
  const pairs: Pair[] = [];
  for (const [i, trial] of expected.entries()) {
    const pair = {} as Pair;
    for (const variant of [...names.slice(i % names.length), ...names.slice(0, i % names.length)]) {
      const sample = execFileSync(process.execPath, ["--import", "tsx", import.meta.filename], {
        input: JSON.stringify({ variant, trial }), encoding: "utf8", timeout: 60_000,
        env: { ...process.env, BENCH_BEHAVIOR_SAMPLE: "1" },
      });
      pair[variant] = JSON.parse(sample);
    }
    const { modelHash, exploredStates, exploredTransitions } = trial.large;
    console.log(JSON.stringify({ seed: trial.seed, modelHash, exploredStates, exploredTransitions, pair }));
    pairs.push(pair);
  }
  const native = summary(pairs, "native");
  const baseline = summary(pairs, "baseline");
  const suggestedPairs = Math.max(8, Math.ceil((1.96 * native.sdPct / 5) ** 2));
  console.log(JSON.stringify({
    phase, baseline, native, tuple: summary(pairs, "tuple"),
    ...(pilot && { suggestedPairs, tolerancePct: Math.max(...pairs.map(p => p.baseline.large.madPct)) }),
  }));
}

if (process.env.BENCH_BEHAVIOR_SAMPLE === "1") {
  const { variant, trial } = JSON.parse(readFileSync(0, "utf8"));
  console.log(JSON.stringify(await measure(variant, trial)));
} else {
  await benchmark();
}
