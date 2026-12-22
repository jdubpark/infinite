import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { TeamProject } from "./team-types.js";

type Options = Record<string, string | boolean>;
const commandSchema = z.object({ command: z.string().min(1).max(4096).refine(value => !value.includes("\0")), args: z.array(z.string().max(4096).refine(value => !value.includes("\0"))).max(64).default([]) }).strict();
export const projectConfigSchema = z.object({ setup: commandSchema.optional(), checks: z.array(commandSchema).max(8), establishChecks: z.literal(true).optional() }).strict();

function commandArray(text: string, flag: string) {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`${flag} must contain a JSON command array.`); }
  if (!Array.isArray(value)) throw new Error(`${flag} must contain a JSON command array.`);
  return value.map(item => commandSchema.parse(item));
}
function detectPackageManager(root: string, pkg: { packageManager?: unknown } | undefined): "pnpm" | "npm" | undefined {
  const isFile = (name: string) => { try { return statSync(join(root, name)).isFile(); } catch { return false; } };
  if (typeof pkg?.packageManager === "string" && pkg.packageManager.startsWith("pnpm@")) return "pnpm";
  if (isFile("pnpm-lock.yaml")) return "pnpm";
  if (isFile("package-lock.json") || isFile("npm-shrinkwrap.json")) return "npm";
  return undefined;
}
export function inferredProjectConfig(root: string, options: Options, allowUnconfiguredChecks = false, existing?: Pick<TeamProject, "setup" | "checks" | "establishChecks">) {
  let inferredSetup: TeamProject["setup"];
  let inferredChecks: TeamProject["checks"] = [];
  if (existing) {
    inferredSetup = existing.setup;
    inferredChecks = existing.checks;
  } else {
    let pkg: { packageManager?: unknown; scripts?: Record<string, unknown> } | undefined;
    try { pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("package.json is unreadable; supply explicit setup and check JSON.");
    }
    const manager = detectPackageManager(root, pkg);
    if (manager === "pnpm") inferredSetup = { command: "pnpm", args: ["install", "--frozen-lockfile"] };
    else if (manager === "npm") inferredSetup = { command: "npm", args: ["ci"] };
    if (pkg?.scripts?.check) inferredChecks = [{ command: manager === "pnpm" ? "pnpm" : "npm", args: ["run", "check"] }];
  }
  const setup = options["--setup-json"] !== undefined ? commandArray(String(options["--setup-json"]), "--setup-json") : inferredSetup ? [inferredSetup] : [];
  const checks = options["--check-json"] !== undefined ? commandArray(String(options["--check-json"]), "--check-json") : inferredChecks;
  const preserveEstablishChecks = options["--check-json"] === undefined && existing?.establishChecks;
  if (!checks.length && !allowUnconfiguredChecks && !preserveEstablishChecks) throw new Error("No package check script was found. Supply --check-json with a JSON array of command objects.");
  if (setup.length > 1) throw new Error("--setup-json contains one setup command at most.");
  return projectConfigSchema.parse({ ...(setup[0] ? { setup: setup[0] } : {}), checks, ...(!checks.length ? { establishChecks: true } : {}) });
}
