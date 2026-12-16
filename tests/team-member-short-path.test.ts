import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { memberShortPath, prepareMemberShortPath } from "../packages/host/src/team-workspace.js";
import { memberLaunchInstructions } from "../packages/host/src/team-prompt-sections.js";

const uid = process.getuid!();

function realTemp(prefix: string) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function cleanup(links: string[], directories: string[]) {
  for (const link of links) try { unlinkSync(link); } catch {}
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
}

test("memberShortPath stays short, stable and distinct per scratch path", () => {
  const scratch = `/${"a".repeat(149)}`;
  const link = memberShortPath(scratch)!;
  assert.ok(link.length <= 40);
  assert.ok(link.startsWith(`/tmp/infinite-${uid}/`));
  assert.equal(link, memberShortPath(scratch));
  assert.notEqual(link, memberShortPath(`/${"b".repeat(149)}`));
  assert.equal(link.slice(`/tmp/infinite-${uid}/`.length), createHash("sha256").update(scratch).digest("hex").slice(0, 12));
  assert.equal(memberShortPath("relative/scratch"), undefined);
});

test("prepareMemberShortPath links to scratch and keeps writes inside it", async () => {
  const scratch = realTemp("short-path-scratch-");
  const other = realTemp("short-path-other-");
  const links: string[] = [];
  try {
    const link = prepareMemberShortPath(scratch)!;
    links.push(link);
    assert.equal(link, memberShortPath(scratch));
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(realpathSync(link), scratch);
    writeFileSync(join(link, "note.txt"), "inside");
    assert.equal(readFileSync(join(scratch, "note.txt"), "utf8"), "inside");
    assert.equal(lstatSync(dirname(link)).mode & 0o777, 0o711);
    assert.equal(prepareMemberShortPath(scratch), link);

    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(`${link}/s.sock`, () => server.close(() => resolve()));
    });

    unlinkSync(link);
    symlinkSync(other, link);
    assert.equal(prepareMemberShortPath(scratch), link);
    assert.equal(readlinkSync(link), scratch);
    assert.equal(realpathSync(other), other);
    assert.deepEqual(readdirSync(other), []);
  } finally {
    cleanup(links, [scratch, other]);
  }
});

test("prepareMemberShortPath refuses a symlinked or missing scratch", () => {
  const real = realTemp("short-path-real-");
  const holder = realTemp("short-path-holder-");
  const scratchLink = join(holder, "scratch");
  symlinkSync(real, scratchLink);
  const missing = join(holder, "missing");
  try {
    assert.equal(prepareMemberShortPath(scratchLink), undefined);
    assert.equal(existsSync(memberShortPath(scratchLink)!) || isLink(memberShortPath(scratchLink)!), false);
    assert.equal(prepareMemberShortPath(missing), undefined);
    assert.equal(isLink(memberShortPath(missing)!), false);
  } finally {
    cleanup([], [real, holder]);
  }
});

function isLink(path: string) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

const base = { scratch: "/work/scratch/member-1", shortPath: "/tmp/infinite-1000/0123456789ab" };

test("memberLaunchInstructions names the short path and the focused-test advice", () => {
  const text = memberLaunchInstructions({ provider: "claude", role: "implementer", merges: false, ...base });
  assert.ok(text.includes(base.shortPath));
  assert.ok(text.includes(base.scratch));
  assert.ok(text.includes("TMPDIR"));
  assert.ok(text.includes("Run focused tests directly in this checkout"));
  const bare = memberLaunchInstructions({ provider: "claude", role: "implementer", merges: false, scratch: base.scratch });
  assert.ok(!bare.includes("/tmp/infinite-"));
  assert.ok(bare.includes("Run focused tests directly in this checkout"));
});

test("memberLaunchInstructions adds the required-checks sentence only when merges is true", () => {
  const merging = memberLaunchInstructions({ provider: "codex", role: "reviewer", merges: true, ...base });
  const quiet = memberLaunchInstructions({ provider: "codex", role: "reviewer", merges: false, ...base });
  assert.ok(merging.includes("required GitHub status checks must pass on the reviewed head"));
  assert.ok(!quiet.includes("required GitHub status checks"));
});

test("memberLaunchInstructions lists read-only commands only for Claude delivery", () => {
  const claudeDelivery = memberLaunchInstructions({ provider: "claude", role: "delivery", merges: true, ...base });
  for (const command of [".git/infinite-team-context.json", "git ls-remote", "gh pr view", "gh pr list", "gh pr checks"]) assert.ok(claudeDelivery.includes(command), command);
  assert.ok(!memberLaunchInstructions({ provider: "codex", role: "delivery", merges: true, ...base }).includes("gh pr view"));
  assert.ok(!memberLaunchInstructions({ provider: "claude", role: "reviewer", merges: true, ...base }).includes("gh pr view"));
});

test("memberLaunchInstructions uses no em or en dashes", () => {
  for (const provider of ["claude", "codex"] as const) for (const role of ["delivery", "reviewer"] as const) for (const merges of [true, false]) {
    assert.ok(!/[–—]/.test(memberLaunchInstructions({ provider, role, merges, ...base })));
  }
});
