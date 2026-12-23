import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Fixture } from "./team-event-store.js";

const prefix = `const { spawnSync } = require("node:child_process");
const { existsSync, writeFileSync } = require("node:fs");
const [kind, workspace, base, held, released, command, ...args] = process.argv.slice(1);
function matchesRead() {
  if (command !== "git" || process.cwd() !== workspace) return false;
  if (kind === "review.tree")
    return args.at(-3) === "rev-parse" && args.at(-2) === "--verify" && args.at(-1) === base + "^{tree}";
  return args.includes("diff") && args.includes("--name-only") && args.at(-3) === base && args.at(-1) === "--" &&
    spawnSync("git", ["cat-file", "-t", args.at(-2)], { encoding: "utf8" }).stdout?.trim() === "commit";
}
function run() {
  const result = spawnSync(command, args, { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
if (!matchesRead()) run();
writeFileSync(held, "", { flag: "wx" });
const deadline = Date.now() + 120000;
setInterval(() => {
  if (!existsSync(held)) {
    if (existsSync(released)) run();
    process.exit(1);
  }
  if (Date.now() >= deadline) process.exit(1);
}, 10);`;

export function holdEventRead(f: Fixture, kind: "review.tree" | "repair.paths") {
  const held = join(f.config.stateDir, kind + ".held");
  const released = join(f.config.stateDir, kind + ".released");
  f.config.teams!.commandPrefix = { command: process.execPath, args: ["-e", prefix, kind, f.run.workspace, f.run.baseCommit, held, released] };
  return { held: () => existsSync(held), release: () => renameSync(held, released) };
}
