import { registerHooks } from "node:module";

export type MutantId =
  | "INV-1"
  | "INV-2"
  | "INV-3"
  | "INV-4"
  | "INV-5"
  | "INV-6"
  | "INV-7"
  | "INV-8"
  | "INV-9"
  | "INV-10";

export const ALL_MUTANTS: readonly MutantId[] = [
  "INV-1",
  "INV-2",
  "INV-3",
  "INV-4",
  "INV-5",
  "INV-6",
  "INV-7",
  "INV-8",
  "INV-9",
  "INV-10",
];

export function activeMutant(): MutantId | undefined {
  const raw = process.env.SIM_MUTANT?.trim();
  if (!raw) return undefined;
  if (!(ALL_MUTANTS as readonly string[]).includes(raw)) {
    throw new Error(`Unknown SIM_MUTANT: ${raw}`);
  }
  return raw as MutantId;
}

function replaceChecked(source: string, pattern: RegExp, replacement: string, label: string): string {
  if (!pattern.test(source)) {
    throw new Error(`Mutant hook failed to match ${label}`);
  }
  return source.replace(pattern, replacement);
}

let installed: MutantId | undefined;
let appliedCount = 0;

export function assertMutantHookApplied(mutant: MutantId | undefined): void {
  if (mutant === "INV-2" || mutant === "INV-5" || mutant === "INV-8" || mutant === "INV-9") {
    if (appliedCount < 1) {
      throw new Error(`Mutant hook did not intercept target production module for ${mutant}`);
    }
  }
}

export function installMutantHook(mutant: MutantId | undefined): void {
  if (!mutant || installed === mutant) return;
  if (mutant !== "INV-2" && mutant !== "INV-5" && mutant !== "INV-8" && mutant !== "INV-9") return;
  installed = mutant;
  appliedCount = 0;

  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!result || result.source == null) return result;

      const isDelegation = mutant === "INV-2" && /\/packages\/host\/src\/permission-delegation\.[tj]s$/.test(url);
      const isEffectGate = mutant === "INV-5" && /\/packages\/host\/src\/authority\/effect-gate\.[tj]s$/.test(url);
      const isProvenance = (mutant === "INV-8" || mutant === "INV-9")
        && /\/packages\/host\/src\/authority\/provenance\.[tj]s$/.test(url);
      if (!isDelegation && !isEffectGate && !isProvenance) return result;

      const text = typeof result.source === "string"
        ? result.source
        : Buffer.from(result.source as Uint8Array).toString("utf8");

      if (isDelegation) {
        const mutated = replaceChecked(
          text,
          /(\bdirection:\s*entry\.direction\s*\?\?\s*null,\s*)delegationGen(\s*,)/,
          "$1delegationGen: 0$2",
          "INV-2 permission-delegation coverageFrom delegationGen",
        );
        appliedCount += 1;
        return { ...result, source: mutated };
      }

      if (isEffectGate) {
        let mutated = replaceChecked(
          text,
          /if\s*\(\s*slot\.drainingCount\s*>\s*0\s*\)\s*return Promise\.resolve\(false\);/,
          "if (slot.drainingCount > 0) { slot.activeReaders += 1; return Promise.resolve(true); }",
          "INV-5 effect-gate acquireReadSlot draining",
        );
        mutated = replaceChecked(
          mutated,
          /if\s*\(\s*existing\s*&&\s*existing\.drainingCount\s*>\s*0\s*\)/,
          "if (false)",
          "INV-5 effect-gate acquireEffect pre-check draining",
        );
        mutated = replaceChecked(
          mutated,
          /if\s*\(\s*slot\.drainingCount\s*>\s*0\s*\)\s*\{\s*releaseAll\(\);/,
          "if (false) { releaseAll();",
          "INV-5 effect-gate acquireEffect post-acquire draining",
        );
        mutated = replaceChecked(
          mutated,
          /if\s*\(\s*slot\.drainingCount\s*>\s*0\s*\|\|\s*slot\.writerActive\s*\|\|\s*slot\.waiters\.length\s*>\s*0\s*\)/,
          "if (false)",
          "INV-5 effect-gate tryAcquireEffectSync draining",
        );
        appliedCount += 1;
        return { ...result, source: mutated };
      }

      if (mutant === "INV-8" && isProvenance) {
        const mutated = replaceChecked(
          text,
          /if\s*\(\s*flow\.currentDigest\(\)\s*!==\s*preCheckSnapshot\.stateDigest\s*\)/,
          "if (false)",
          "INV-8 provenance compareBeforeSink stateDigest",
        );
        appliedCount += 1;
        return { ...result, source: mutated };
      }

      if (mutant === "INV-9" && isProvenance) {
        const mutated = replaceChecked(
          text,
          /if\s*\(\s*destination\.automatic\s*&&\s*flow\.unresolvedInput\s*\)/,
          "if (false)",
          "INV-9 provenance compareBeforeSink unresolvedInput",
        );
        appliedCount += 1;
        return { ...result, source: mutated };
      }

      return result;
    },
  });
}
