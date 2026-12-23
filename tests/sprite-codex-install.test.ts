import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";

test("the isolated reviewer wrapper matches the host pin and serializes access to the dedicated login", {
  skip: process.platform !== "linux", timeout: 20_000,
}, async t => {
  const original = readFileSync("deploy/ubuntu/codex-reviewer.sh", "utf8");
  const source = readFileSync("packages/host/src/sprites/codex-runtime.ts", "utf8");
  assert.ok(source.includes(createHash("sha256").update(original).digest("hex")));
  const root = mkdtempSync(join(tmpdir(), "isolated-login-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const login = join(root, "login"), fake = join(root, "agent"), wrapper = join(root, "wrapper");
  mkdirSync(login, { mode: 0o700 });
  writeFileSync(join(login, "auth.json"), "{}", { mode: 0o600 });
  writeFileSync(fake, `#!/bin/sh
set -eu
[ "$HOME" = "$PWD" ]
[ "$TMPDIR" = "$HOME/tmp" ]
[ "$CODEX_HOME" = "${login}" ]
[ -z "\${SENTINEL:-}" ]
echo ready
read -r _line
`, { mode: 0o700 });
  writeFileSync(wrapper, original.replace("/var/lib/infinite-codex-reviewer", root)
    .replace("= infinite-codex-reviewer ]", '= "' + userInfo().username + '" ]')
    .replace("/opt/infinite-codex-reviewer/bin/codex", fake), { mode: 0o700 });
  const child = spawn(wrapper, [], { env: { SENTINEL: "outer" } });
  t.after(() => { child.kill(); });
  const exit = once(child, "close");
  const first = await Promise.race([once(child.stdout, "data").then(([data]) => data.toString().trim()), exit]);
  assert.equal(first, "L");
  child.stdin.write("start\n");
  assert.equal((await once(child.stdout, "data"))[0].toString().trim(), "ready");
  assert.equal(spawnSync(wrapper, [], { timeout: 5000 }).status, 75);
  child.stdin.end("done\n");
  assert.equal((await exit)[0], 0);
  assert.equal(spawnSync(wrapper, [], { input: "start\ndone\n", timeout: 5000 }).status, 0);
  assert.deepEqual(readdirSync(root).sort(), ["agent", "login", "wrapper"]);
  writeFileSync(join(login, "config.toml"), "");
  assert.equal(spawnSync(wrapper, [], { input: "start\ndone\n", timeout: 5000 }).status, 1);
});
