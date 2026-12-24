import { z } from "zod";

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
