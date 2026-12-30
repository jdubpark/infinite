import test from "node:test";
import assert from "node:assert/strict";
import { matchDestructive } from "../packages/attention/src/destructive.js";
import { rand } from "./outcome-sim-script.js";

test("destructive commands are named by pattern", () => {
  assert.equal(matchDestructive("rm -rf node_modules"), "rm-recursive-force");
  assert.equal(matchDestructive("rm -fr ./build"), "rm-recursive-force");
  assert.equal(matchDestructive("rm --recursive --force dist"), "rm-recursive-force-long");
  assert.equal(matchDestructive("git push --force origin main"), "git-push-force");
  assert.equal(matchDestructive("git push -f"), "git-push-force");
  assert.equal(matchDestructive("git push --force-with-lease"), "git-push-force");
  assert.equal(matchDestructive("git reset --hard HEAD~1"), "git-reset-hard");
  assert.equal(matchDestructive("psql -c 'DROP TABLE users'"), "sql-drop-table");
  assert.equal(matchDestructive("TRUNCATE sessions"), "sql-truncate");
  assert.equal(matchDestructive("DELETE FROM users WHERE 1=1"), "sql-delete-from");
  assert.equal(matchDestructive("npm run db:reset"), "db-reset");
  assert.equal(matchDestructive("npx knex migrate:down"), "migration-down");
  assert.equal(matchDestructive("git clean -fd"), "git-clean-force");
  assert.equal(matchDestructive("git checkout -- ."), "git-checkout-discard");
  assert.equal(matchDestructive("git branch -D feature"), "git-branch-delete");
  assert.equal(matchDestructive("chmod -R 777 /srv"), "chmod-world-writable");
  assert.equal(matchDestructive("kubectl delete deployment api"), "kubectl-delete");
  assert.equal(matchDestructive("terraform destroy -auto-approve"), "terraform-destroy");
  assert.equal(matchDestructive("docker system prune -af"), "docker-prune");
  assert.equal(matchDestructive("git clean --force -d"), "git-clean-force");
  assert.equal(matchDestructive("git clean -d --force"), "git-clean-force");
  assert.equal(matchDestructive("rm -r build -f"), "rm-recursive-force");
  assert.equal(matchDestructive("rm -R ./dist -v -f"), "rm-recursive-force");
});

test("a leading echo hides only its own words", () => {
  assert.equal(matchDestructive("echo done && rm -rf build"), "rm-recursive-force");
  assert.equal(matchDestructive("echo start; git reset --hard HEAD"), "git-reset-hard");
  assert.equal(matchDestructive("echo y | git clean -fd"), "git-clean-force");
  assert.equal(matchDestructive("echo nope || DROP TABLE users"), "sql-drop-table");
  assert.equal(matchDestructive("echo rm -rf build"), null);
  assert.equal(matchDestructive("  echo 'git push --force'"), null);
});

test("ordinary commands are not destructive", () => {
  for (const command of [
    "rm -r --dry-run tmp", "rm file.txt", "git push origin main", "git reset --soft HEAD~1",
    "npm test", "ls -la", "git status", "echo DROP TABLE", "select * from users",
    "git clean -n", "rm -r tmp/old-file", "rm -r a; ls -f",
  ])
    assert.equal(matchDestructive(command), null, command);
});

const SIMPLE: ReadonlyArray<[string, RegExp]> = [
  ["rm-recursive-force", /\brm\b\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r)\b/i],
  ["rm-recursive-force-long", /\brm\b\s+(?=.*--recursive)(?=.*--force)/i],
  ["rm-recursive-force", /\brm\b(?=[^\n;&|]*\s-[a-zA-Z]*r)(?=[^\n;&|]*\s-[a-zA-Z]*f)/i],
  ["git-push-force", /\bgit\s+push\b[^\n]*(^|\s)(--force(-with-lease)?|-f)(\s|$|=)/],
  ["git-clean-force", /\bgit\s+clean\b[^\n]*\s(-[a-zA-Z]*f|--force\b)/],
];

test("the patterns that read a line once match like their simple forms, and stay fast on a long line", () => {
  const seed = Number(process.env.DESTRUCTIVE_SEED ?? 757), r = rand(seed);
  const words = ["rm", "rm", "RM", "rmx", "-rm", "git push", "git clean", "git\npush", "-r", "-f", "-rf", "-Rvf", "-rf1", "-rv", "--recursive", "--force", "--force-with-lease", "--force=1", "--forced", "a", "-", "'rm'"];
  const gaps = [" ", " ", " ", " ", "  ", "\n", "\t", "\r", "\u2028", ";", "&", "|", ""];
  const matched = new Set<string>();
  for (let step = 0; step < 40_000; step++) {
    const text = `x${Array.from({ length: r.int(1, 10) }, () => r.pick(gaps) + r.pick(words)).join("")}`;
    const expected = SIMPLE.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
    if (expected) matched.add(expected);
    assert.equal(matchDestructive(text), expected, `seed=${seed} step=${step} ${JSON.stringify(text)}`);
  }
  assert.equal(matched.size, 4);
  for (const part of ["rm file ", "rm -", "rm -r ", "git push origin ", "git clean -n ", "rm\n"]) {
    const started = performance.now();
    assert.equal(matchDestructive(part.repeat(500_000 / part.length)), null, part);
    assert.ok(performance.now() - started < 2_000, `${part}: ${(performance.now() - started).toFixed(0)} ms`);
  }
  assert.equal(matchDestructive(`rm -${"r".repeat(500_000)}`), null);
});
