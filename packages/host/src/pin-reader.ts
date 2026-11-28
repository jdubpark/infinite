import { blobReader } from "./git-stream.js";
import type { BlobReader } from "./git-stream.js";
import { objectiveError } from "./objective-record.js";
import type { PinResolution } from "./objective-ops.js";
import type { Pin } from "./objective-types.js";
import type { ProjectSourceService } from "./project-source.js";
import type { TeamCommand } from "./team-types.js";

export type PinReader = (projectId: string, paths: readonly string[], signal?: AbortSignal) => Promise<PinResolution>;

export function pinReaderOf(
  source: Pick<ProjectSourceService, "baseTip">,
  prefix: () => TeamCommand | undefined,
  reader: BlobReader = blobReader(prefix),
): PinReader {
  return async (projectId, paths, signal = new AbortController().signal) => {
    let tip: Awaited<ReturnType<typeof source.baseTip>>;
    try {
      tip = await source.baseTip(projectId, signal);
    } catch {
      throw objectiveError("objective-pins-unavailable");
    }
    if (tip === undefined) throw objectiveError("objective-pins-unavailable");
    const entries = new Map<string, Pin>();
    for (const path of paths) {
      const found = await reader.pin(tip.mirror, tip.commit, path, signal);
      if (found.state !== "regular") throw objectiveError("objective-pin-unresolved");
      entries.set(path, { path, blob: found.blob, mode: found.mode });
    }
    return { commit: tip.commit, entries };
  };
}
