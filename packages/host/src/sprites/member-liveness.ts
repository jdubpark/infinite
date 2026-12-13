import { spriteCensus, type SpriteCensusSource } from "../process-census.js";
import { isWorkerStateLive } from "../session-listing.js";
import { TeamError } from "../team-workspace.js";
import type { Session, WorkerState } from "../types.js";

export async function assertHostRuntime(session: Pick<Session, "team" | "runtime">, sprites?: SpriteCensusSource) {
  if (session.runtime?.transport !== "sprite") return;
  const result = await spriteCensus(session.runtime, sprites, session.team);
  throw new TeamError(409, "runtime-not-retirable", result === "gone"
    ? "The member Sprite is gone."
    : "The member Sprite's status is unknown. The host cannot retire it as a local process.");
}

export async function liveSessions<T extends Omit<WorkerState, "screen"> & Pick<Session, "team">>(
  sessions: readonly T[], sprites?: SpriteCensusSource, probeLocal = true,
): Promise<T[]> {
  const live = await Promise.all(sessions.map(session => {
    if (session.status === "running" || session.status === "starting") return true;
    if (session.status === "exited") return false;
    if (session.runtime?.transport === "sprite")
      return spriteCensus(session.runtime, sprites, session.team).then(result => result === "unknown");
    return probeLocal && isWorkerStateLive({ ...session, screen: "" });
  }));
  return sessions.filter((_, index) => live[index]);
}
