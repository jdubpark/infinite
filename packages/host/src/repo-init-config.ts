import { lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ProjectSource, TeamProject } from "./team-types.js";

type Options = Record<string, string | boolean>;
const commandSchema = z.object({ command: z.string().min(1).max(4096).refine(value => !value.includes("\0")), args: z.array(z.string().max(4096).refine(value => !value.includes("\0"))).max(64).default([]) }).strict();
const projectConfigSchema = z.object({ setup: commandSchema.optional(), checks: z.array(commandSchema).max(8), establishChecks: z.literal(true).optional() }).strict();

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

export function keptSource(options: Options, saved: ProjectSource | undefined, inferred: ProjectSource): ProjectSource | undefined {
  if (options["--source"] !== undefined) return inferred;
  if (options["--base-branch"] === undefined) return saved;
  if (saved?.mode === "github") return { ...saved, baseBranch: String(options["--base-branch"]) };
  return options["--delivery"] !== undefined ? saved : inferred;
}

type SavedSettings = { team?: object; linear?: unknown; teamwork?: string | null; source?: unknown; autonomy?: unknown };
export function changedSettings(before: SavedSettings, after: SavedSettings): string[] {
  const settings = ({ team, linear, teamwork, source, autonomy }: SavedSettings): Record<string, unknown> => ({
    ...Object.fromEntries(Object.entries(team ?? {}).map(([name, value]) => [`team.${name}`, value])), linear, teamwork: teamwork ?? undefined, source, autonomy,
  });
  const old = settings(before);
  const next = settings(after);
  const shown = (value: unknown) => value === undefined ? "none" : JSON.stringify(value).replace(/[\x7f-\x9f]/g, " ");
  return Object.keys({ ...old, ...next }).filter(name => !isDeepStrictEqual(old[name], next[name])).map(name => `Changed ${name}: ${shown(old[name])} -> ${shown(next[name])}`);
}

const MAX_MANIFEST_BYTES = 1024 * 1024;
function manifestText(root: string, name: string): string | undefined {
  try {
    const path = join(root, name), info = lstatSync(path);
    return info.isFile() && info.size <= MAX_MANIFEST_BYTES ? readFileSync(path, "utf8") : undefined;
  } catch { return undefined; }
}
export type ManifestReader = { has(name: string): boolean; text(name: string): string | undefined };
const folderReader = (root: string): ManifestReader => ({
  has: name => { try { return lstatSync(join(root, name)).isFile(); } catch { return false; } },
  text: name => manifestText(root, name),
});
function packageManifest(read: ManifestReader): { packageManager?: unknown; scripts?: Record<string, unknown> } | undefined {
  try {
    const value: unknown = JSON.parse(read.text("package.json") ?? "null");
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}
const INSTALL: Record<string, string[]> = {
  pnpm: ["install", "--frozen-lockfile"], npm: ["ci"], yarn: ["install", "--frozen-lockfile"], "yarn-berry": ["install", "--immutable"], bun: ["install", "--frozen-lockfile"],
};

export function detectedProjectConfig(root: string, read: ManifestReader = folderReader(root)): z.infer<typeof projectConfigSchema> {
  const { has } = read;
  const pkg = packageManifest(read);
  const declared = typeof pkg?.packageManager === "string" ? pkg.packageManager : "";
  const locked = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lock") ? "bun"
    : has("package-lock.json") || has("npm-shrinkwrap.json") ? "npm" : undefined;
  const manager = locked ?? /^(pnpm|yarn|bun|npm)@/.exec(declared)?.[1] ?? "npm";
  const install = manager === "yarn" && /^yarn@(?!1\.)/.test(declared) ? "yarn-berry" : manager;
  const script = (name: string) => {
    const body = pkg?.scripts?.[name];
    return typeof body === "string" && body.trim() && !body.includes("no test specified") ? { command: manager, args: ["run", name] } : undefined;
  };
  const makefile = read.text("Makefile") ?? "";
  const target = (name: string) => new RegExp(`^${name}[ \\t]*:(?!=)`, "m").test(makefile) ? { command: "make", args: [name] } : undefined;
  const check = script("check") ?? target("check") ?? script("test") ?? target("test")
    ?? (has("Cargo.toml") ? { command: "cargo", args: ["test"] } : has("go.mod") ? { command: "go", args: ["test", "./..."] } : undefined);
  return projectConfigSchema.parse({
    ...(pkg && locked ? { setup: { command: manager, args: INSTALL[install] } } : {}),
    ...(check ? { checks: [check] } : { checks: [], establishChecks: true }),
  });
}

export function addedProjectLines(project: { id: string; name: string; origin: string; created?: boolean; team?: Pick<TeamProject, "setup" | "checks"> }): string[] {
  const shown = (step: { command: string; args: string[] }) => [step.command, ...step.args].join(" ").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  const { setup, checks = [] } = project.team ?? {};
  return [
    `${project.created === false ? "Already added" : "Added"} ${project.name} (${project.id})`,
    `  Source  ${project.origin}`,
    ...(setup ? [`  Setup   ${shown(setup)}`] : []),
    `  Checks  ${checks.length ? checks.map(shown).join(" · ") : "none found; the first team run defines them"}`,
    `Start work with: infinite start --project ${project.id} "task"`,
  ];
}
