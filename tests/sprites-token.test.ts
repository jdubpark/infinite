import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readConfig } from "../packages/host/src/config.js";
import { readSpritesToken } from "../packages/host/src/sprites/token.js";
import { mkdtempSecure } from "./helpers.js";

test("the host accepts a private group-readable Sprites token and rejects unsafe files and ancestors", t => {
  const root = mkdtempSecure("sprites-token-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "secrets");
  mkdirSync(dir, { mode: 0o750 });
  const path = join(dir, "token");
  const token = `fm2_${randomBytes(32).toString("hex")}`;
  writeFileSync(path, `${token}\n`, { mode: 0o640 });
  const read = (file = path) => readSpritesToken(file, { trustedUid: process.getuid!() });
  assert.equal(read(), token);
  if (process.getuid!() !== 0) assert.throws(() => readSpritesToken(path), /unsafe/);
  chmodSync(dir, 0o770);
  assert.throws(() => read(), /writable by an account other than root/);
  chmodSync(dir, 0o750);
  symlinkSync(dir, join(root, "alias"));
  assert.throws(() => read(join(root, "alias", "token")), /not a real directory/);
  symlinkSync(path, join(root, "link"));
  assert.throws(() => read(join(root, "link")), /symbolic link/);
  for (const mode of [0o660, 0o644]) {
    chmodSync(path, mode);
    assert.throws(() => read(), /writable by its group or open to other users/);
  }
  chmodSync(path, 0o640);
  for (const invalid of ["", "fm2_short", token.slice(4), `${token} other`, "fm2_" + "a".repeat(4097)]) {
    writeFileSync(path, invalid);
    assert.throws(() => read(), /Invalid Sprites token/);
  }
  writeFileSync(path, token.padEnd(8193));
  assert.throws(() => read(), /too large/);
});

test("readConfig rejects token paths under state and project roots and prefixes that cannot form Sprite names", t => {
  const root = mkdtempSecure("sprites-config-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keyFile = join(root, "key");
  writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const stateDir = join(root, "state");
  const project = join(root, "project");
  const alias = join(root, "alias");
  mkdirSync(project);
  symlinkSync(project, alias);
  const file = join(root, "config.json");
  const read = (tokenPath: string, namePrefix?: string) => {
    writeFileSync(file, JSON.stringify({
      port: 0, origin: "http://127.0.0.1", environment: "local", keyFile, stateDir, runDir: join(root, "run"),
      tokens: [{ id: "device", label: "Device", role: "owner", hash: "a".repeat(64) }],
      projects: [{ id: "p", name: "Project", path: alias }],
      sprites: { tokenPath, namePrefix, pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 } },
    }));
    return readConfig(file).config;
  };
  for (const dir of [stateDir, project, alias]) assert.throws(() => read(join(dir, "token")), /sprites.tokenPath must be outside/);
  const outside = join(root, "state-secrets", "token");
  assert.throws(() => read(outside, "bad--"), /consecutive hyphens/);
  assert.equal(read(outside).sprites?.namePrefix, "inf-");
});
