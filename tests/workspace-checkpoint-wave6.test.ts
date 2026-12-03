import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHUNK_FRAME_BYTES, decodeChunkBatch, encodeChunkBatch, validateWorkspaceManifest,
  WORKSPACE_LIMITS, type WorkspaceEntry, type WorkspaceManifest,
} from "../packages/host/src/workspace-checkpoint.js";
import { readSyncState } from "../packages/host/src/sync-service.js";

function sha(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function referenceEncodeChunkBatch(chunks: { hash: string; bytes: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  for (const { hash, bytes } of chunks) {
    const frame = Buffer.alloc(CHUNK_FRAME_BYTES);
    frame.write(hash, 0, "hex");
    frame.writeUInt32BE(bytes.length, 32);
    parts.push(frame, bytes);
  }
  return Buffer.concat(parts);
}

function buildManifest(roots: string[], entries: WorkspaceEntry[]): WorkspaceManifest {
  const body = {
    version: 1 as const,
    capturedAt: "2026-01-01T00:00:01.000Z",
    captureStartedAt: "2026-01-01T00:00:00.000Z",
    cwd: { root: 0, path: "" },
    roots,
    entries,
  };
  return { ...body, id: sha(JSON.stringify(body)) };
}

test("encodeChunkBatch and decodeChunkBatch round-trip and match reference encoding", () => {
  const empty = encodeChunkBatch([]);
  assert.equal(empty.length, 0);
  assert.deepEqual(decodeChunkBatch(empty), []);

  const oneBytes = randomBytes(128);
  const one = [{ hash: sha(oneBytes), bytes: oneBytes }];
  const oneEncoded = encodeChunkBatch(one);
  assert.equal(Buffer.compare(oneEncoded, referenceEncodeChunkBatch(one)), 0);
  const oneDecoded = decodeChunkBatch(oneEncoded);
  assert.equal(oneDecoded.length, 1);
  assert.equal(oneDecoded[0]!.hash, one[0]!.hash);
  assert.equal(Buffer.compare(oneDecoded[0]!.bytes, oneBytes), 0);

  const many = Array.from({ length: WORKSPACE_LIMITS.batchChunks }, (_, index) => {
    const bytes = Buffer.alloc(1024, index & 0xff);
    return { hash: sha(bytes), bytes };
  });
  const manyEncoded = encodeChunkBatch(many);
  assert.equal(Buffer.compare(manyEncoded, referenceEncodeChunkBatch(many)), 0);
  const manyDecoded = decodeChunkBatch(manyEncoded);
  assert.equal(manyDecoded.length, WORKSPACE_LIMITS.batchChunks);
  for (let i = 0; i < many.length; i++) {
    assert.equal(manyDecoded[i]!.hash, many[i]!.hash);
    assert.equal(Buffer.compare(manyDecoded[i]!.bytes, many[i]!.bytes), 0);
  }
});

test("encodeChunkBatch enforces invalid-chunk precedence and batch bounds", () => {
  const validBytes = Buffer.from("ok");
  const validChunk = { hash: sha(validBytes), bytes: validBytes };
  const overBatchWithInvalidTail = [
    ...Array.from({ length: WORKSPACE_LIMITS.batchChunks }, () => validChunk),
    { hash: "not-a-hash", bytes: validBytes },
  ];
  assert.throws(() => encodeChunkBatch(overBatchWithInvalidTail), /Invalid workspace chunk/);

  const overChunkSize = { hash: sha("oversized"), bytes: Buffer.alloc(WORKSPACE_LIMITS.chunkBytes + 1) };
  assert.throws(() => encodeChunkBatch([...Array.from({ length: WORKSPACE_LIMITS.batchChunks }, () => validChunk), overChunkSize]), /Invalid workspace chunk/);

  assert.throws(
    () => encodeChunkBatch(Array.from({ length: WORKSPACE_LIMITS.batchChunks + 1 }, () => validChunk)),
    /Workspace chunk batch exceeds its bound/,
  );

  const fullChunk = { hash: sha("full"), bytes: Buffer.alloc(WORKSPACE_LIMITS.chunkBytes) };
  const exactBudgetRemaining = WORKSPACE_LIMITS.batchBytes - 7 * (CHUNK_FRAME_BYTES + WORKSPACE_LIMITS.chunkBytes) - CHUNK_FRAME_BYTES;
  const exactLast = { hash: sha("exact"), bytes: Buffer.alloc(exactBudgetRemaining) };
  const exactBatch = [...Array.from({ length: 7 }, () => fullChunk), exactLast];
  assert.equal(encodeChunkBatch(exactBatch).length, WORKSPACE_LIMITS.batchBytes);

  const overByteLast = { hash: sha("over"), bytes: Buffer.alloc(exactBudgetRemaining + 1) };
  assert.throws(() => encodeChunkBatch([...Array.from({ length: 7 }, () => fullChunk), overByteLast]), /Workspace chunk batch exceeds its bound/);
});

test("validateWorkspaceManifest resolves multi-hop symlinks and rejects escapes, root traversal, cycles, and differing duplicates", () => {
  const roots = ["/home/dev/projects/root-a", "/home/dev/projects/root-b"];
  const fileBytes = Buffer.from("hello");
  const fileHash = sha(fileBytes);
  const validManifest = buildManifest(roots, [
    { root: 0, path: "", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub/dir", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub/dir/target.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [fileHash] },
    { root: 0, path: "sub/link-rel", kind: "symlink", mode: 0o777, target: "dir/link-to-b" },
    { root: 0, path: "sub/dir/link-to-b", kind: "symlink", mode: 0o777, target: "/home/dev/projects/root-b/hop" },
    { root: 0, path: "sub/dir/up-link", kind: "symlink", mode: 0o777, target: "../dir/target.txt" },
    { root: 1, path: "", kind: "directory", mode: 0o755 },
    { root: 1, path: "hop", kind: "symlink", mode: 0o777, target: "/home/dev/projects/root-a/sub/dir/target.txt" },
  ]);
  const validated = validateWorkspaceManifest(validManifest, roots);
  assert.equal(validated.id, validManifest.id);

  assert.throws(
    () => validateWorkspaceManifest(buildManifest(["/home/dev/projects/root-a"], [
      { root: 0, path: "", kind: "directory", mode: 0o755 },
      { root: 0, path: "escape-abs", kind: "symlink", mode: 0o777, target: "/etc/passwd" },
    ])),
    /Workspace symlink escapes selected roots/,
  );

  assert.throws(
    () => validateWorkspaceManifest(buildManifest(["/home/dev/projects/root-a"], [
      { root: 0, path: "", kind: "directory", mode: 0o755 },
      { root: 0, path: "escape-rel", kind: "symlink", mode: 0o777, target: "../outside/secret" },
    ])),
    /Workspace symlink escapes selected roots/,
  );

  assert.throws(
    () => validateWorkspaceManifest(buildManifest(["/home/dev/projects/root-a"], [
      { root: 0, path: "", kind: "directory", mode: 0o755 },
      { root: 0, path: "escape-parent", kind: "symlink", mode: 0o777, target: ".." },
    ])),
    /Workspace symlink escapes selected roots/,
  );

  assert.throws(
    () => validateWorkspaceManifest(buildManifest(["/home/dev/projects/root-a"], [
      { root: 0, path: "", kind: "directory", mode: 0o755 },
      { root: 0, path: "above-root", kind: "symlink", mode: 0o777, target: "../../../../../../etc/passwd" },
    ])),
    /Workspace symlink traverses above the filesystem root/,
  );

  assert.throws(
    () => validateWorkspaceManifest(buildManifest(["/home/dev/projects/root-a"], [
      { root: 0, path: "", kind: "directory", mode: 0o755 },
      { root: 0, path: "a", kind: "symlink", mode: 0o777, target: "b" },
      { root: 0, path: "b", kind: "symlink", mode: 0o777, target: "a" },
    ])),
    /Workspace symlink cycle is unsupported/,
  );

  const chain40Entries: WorkspaceEntry[] = [
    { root: 0, path: "", kind: "directory", mode: 0o755 },
    { root: 0, path: "target.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [fileHash] },
  ];
  for (let i = 0; i <= 40; i++) {
    chain40Entries.push({ root: 0, path: `l${i}`, kind: "symlink", mode: 0o777, target: i === 40 ? "target.txt" : `l${i + 1}` });
  }
  assert.doesNotThrow(() => validateWorkspaceManifest(buildManifest(["/home/dev/projects/root-a"], chain40Entries)));

  const chain41Entries: WorkspaceEntry[] = [
    { root: 0, path: "", kind: "directory", mode: 0o755 },
    { root: 0, path: "target.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [fileHash] },
  ];
  for (let i = 0; i <= 41; i++) {
    chain41Entries.push({ root: 0, path: `l${i}`, kind: "symlink", mode: 0o777, target: i === 41 ? "target.txt" : `l${i + 1}` });
  }
  assert.throws(
    () => validateWorkspaceManifest(buildManifest(["/home/dev/projects/root-a"], chain41Entries)),
    /Workspace symlink cycle is unsupported/,
  );

  const nestedRoots = ["/home/dev/projects/app", "/home/dev/projects/app/sub"];
  const stampA = sha("stamp-a");
  const stampB = sha("stamp-b");
  const identicalNested = buildManifest(nestedRoots, [
    { root: 0, path: "", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub/item.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [fileHash], sourceStamp: stampA },
    { root: 1, path: "", kind: "directory", mode: 0o755 },
    { root: 1, path: "item.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [fileHash], sourceStamp: stampA },
  ]);
  assert.doesNotThrow(() => validateWorkspaceManifest(identicalNested, nestedRoots));

  const differingModeNested = buildManifest(nestedRoots, [
    { root: 0, path: "", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub/item.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [fileHash] },
    { root: 1, path: "", kind: "directory", mode: 0o755 },
    { root: 1, path: "item.txt", kind: "file", mode: 0o755, size: fileBytes.length, chunks: [fileHash] },
  ]);
  assert.throws(() => validateWorkspaceManifest(differingModeNested, nestedRoots), /Invalid workspace manifest/);

  const differingChunkNested = buildManifest(nestedRoots, [
    { root: 0, path: "", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub/item.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [fileHash] },
    { root: 1, path: "", kind: "directory", mode: 0o755 },
    { root: 1, path: "item.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [sha("other")] },
  ]);
  assert.throws(() => validateWorkspaceManifest(differingChunkNested, nestedRoots), /Invalid workspace manifest/);

  const differingStampNested = buildManifest(nestedRoots, [
    { root: 0, path: "", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub", kind: "directory", mode: 0o755 },
    { root: 0, path: "sub/item.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [fileHash], sourceStamp: stampA },
    { root: 1, path: "", kind: "directory", mode: 0o755 },
    { root: 1, path: "item.txt", kind: "file", mode: 0o644, size: fileBytes.length, chunks: [fileHash], sourceStamp: stampB },
  ]);
  assert.throws(() => validateWorkspaceManifest(differingStampNested, nestedRoots), /Invalid workspace manifest/);
});

test("readSyncState validates state shape and handles missing files", () => {
  const dir = mkdtempSync(join(tmpdir(), "infinite-sync-state-"));
  try {
    assert.equal(readSyncState(join(dir, "missing.json")), undefined);

    const valid = {
      pid: 4242,
      projectId: "proj-1",
      root: "/home/dev/projects/app",
      origin: "https://host.example",
      startedAt: "2026-01-01T00:00:00.000Z",
    };

    for (const bad of [
      "null",
      "[]",
      JSON.stringify({ pid: "bad" }),
      JSON.stringify({ pid: 1.5 }),
      "{}",
      JSON.stringify({ pid: 4242 }),
      JSON.stringify({ ...valid, pid: 0 }),
      JSON.stringify({ ...valid, pid: -5 }),
      JSON.stringify({ ...valid, pid: Number.MAX_SAFE_INTEGER + 1 }),
      JSON.stringify({ ...valid, root: 123 }),
      JSON.stringify({ ...valid, skipped: -1 }),
      JSON.stringify({ ...valid, skipped: Number.MAX_SAFE_INTEGER + 1 }),
      JSON.stringify({ ...valid, problem: 99 }),
      JSON.stringify({ ...valid, startedAt: "not-a-date" }),
      JSON.stringify({ ...valid, lastCommitAt: "bad" }),
    ]) {
      const file = join(dir, "state.json");
      writeFileSync(file, bad, "utf8");
      assert.throws(() => readSyncState(file), /Invalid sync service state/, bad);
    }

    const validFile = join(dir, "valid.json");
    writeFileSync(validFile, JSON.stringify(valid), "utf8");
    assert.deepEqual(readSyncState(validFile), valid);

    const withOptionals = {
      ...valid,
      publisherId: "00000000-0000-4000-8000-000000000001",
      lastCommitAt: "2026-01-01T00:00:01.000Z",
      lastManifest: "a".repeat(64),
      problem: "Waiting to retry",
      skipped: 0,
      poolLeases: true,
      bootId: "fixture-boot",
      processStart: "1",
    };
    writeFileSync(validFile, JSON.stringify({ ...withOptionals, extra: "ignored", ["__proto__"]: { extra: "ignored" } }), "utf8");
    assert.deepEqual(readSyncState(validFile), withOptionals);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
