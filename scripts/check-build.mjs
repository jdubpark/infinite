import { execFileSync, spawn } from "node:child_process";

const libraries = ["@infinite/attention", "@infinite/remote", "@infinite/tui"];
const host = "@infinite/host";
const builds = new Set([...libraries, host]);
const build = (name) => ["npm", "run", "build", "-w", name];

async function runTogether(...commands) {
  const codes = await Promise.all(commands.map(([command, ...args]) => new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("error", (error) => console.error(error));
    child.on("close", (code) => resolve(code ?? 1));
  })));
  const failure = codes.findLast((code) => code !== 0);
  if (failure !== undefined) process.exit(failure);
}

function buildChecksTypes(name, scripts = {}) {
  return builds.has(name)
    && scripts.build === "sh ../../scripts/cloud-npm.sh 'tsc -p tsconfig.json'"
    && scripts.typecheck === "sh ../../scripts/cloud-npm.sh 'tsc --noEmit -p tsconfig.json'"
    && !scripts.prebuild && !scripts.postbuild && !scripts.pretypecheck && !scripts.posttypecheck;
}

await runTogether(...libraries.map(build));
await runTogether(["npm", "run", "check:size"]);
await runTogether(["npm", "run", "check:comments"]);
await runTogether(build(host), ["tsc", "-p", "tsconfig.type-tests.json"]);

const workspaces = JSON.parse(execFileSync("npm", ["pkg", "get", "name", "scripts", "--workspaces", "--json"]));
for (const name of [...builds, "@infinite/mobile"]) {
  if (!workspaces[name]?.scripts?.typecheck) throw new Error(`Missing typecheck for ${name}`);
}
const remaining = Object.entries(workspaces)
  .filter(([name, { scripts }]) => !buildChecksTypes(name, scripts))
  .map(([name]) => `--workspace=${name}`);
const checks = [["tsc", "-p", "tsconfig.mcp-exact.json"]];
if (remaining.length) checks.push(["npm", "run", "typecheck", "--if-present", ...remaining]);
await runTogether(...checks);
