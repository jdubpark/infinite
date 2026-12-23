import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { checkCredentials } from "./guest-credentials.js";
import { JsonLines } from "./link-protocol.js";

export const viewerScript = "/opt/infinite/packages/host/dist/sprites/codex-viewer.js";

export const viewerArgs = z.tuple([
  z.string().regex(/^[a-f0-9]{40}$/), z.string().regex(/^[a-f0-9]{40}$/), z.string().regex(/^[a-f0-9]{64}$/),
]);

const path = z.string().min(1).max(1024).refine(name => !/[\x00-\x1f]/.test(name) &&
  name.split("/").every(part => part && ![".", "..", ".git"].includes(part)));
export const reviewRead = z.strictObject({
  op: z.enum(["context", "diff", "list", "read", "search"]),
  path: path.optional(),
  query: z.string().min(1).max(256).regex(/^[^\x00-\x1f]+$/).optional(),
  offset: z.int().nonnegative().optional(),
}).refine(value => (value.op !== "read" || !!value.path) && (value.op === "search") === !!value.query);

const run = promisify(execFile);

async function git(args: string[]) {
  const { stdout } = await run("/usr/bin/git", ["--no-pager", "--no-replace-objects", "--literal-pathspecs",
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }, timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

async function inspect(base: string, head: string, context: string, args: z.infer<typeof reviewRead>) {
  const paths = args.path ? [args.path] : [];
  switch (args.op) {
    case "context": return context;
    case "diff": return git(["diff", "--no-color", "--no-textconv", "--no-ext-diff", "--no-renames", base, head, "--", ...paths]);
    case "list": return git(["ls-tree", "-r", "--name-only", head, "--", ...paths]);
    case "read": return git(["cat-file", "blob", head + ":" + args.path]);
    case "search": return git(["grep", "-n", "-I", "-F", "--no-textconv", "-e", args.query!, head, "--", ...paths]);
  }
}

async function serve() {
  const pins = viewerArgs.parse(process.argv.slice(2));
  const [base, head, digest] = pins;
  const context = readFileSync(".git/infinite-team-context.json", "utf8");
  if (createHash("sha256").update(context).digest("hex") !== digest || (await git(["rev-parse", "HEAD"])).trim() !== head)
    throw new Error("Sprite review source mismatch");
  await git(["merge-base", "--is-ancestor", base, head]);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const send = (data: object) => process.stdout.write(JSON.stringify(data) + "\n");
  const lines = new JsonLines();
  send({ pins });
  for await (const chunk of process.stdin) {
    for (const frame of lines.push(chunk)) {
      if (z.strictObject({ done: z.literal(true) }).safeParse(frame).success) return;
      const { id, args } = z.strictObject({ id: z.uuid(), args: reviewRead }).parse(frame);
      try {
        const content = await inspect(base, head, context, args);
        checkCredentials({ content });
        const start = args.offset ?? 0, end = start + 32_768;
        send({ id, text: content.slice(start, end), next: content.length > end ? end : null });
      } catch { send({ id, error: true }); }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void serve().catch(() => { process.exit(1); });
}
