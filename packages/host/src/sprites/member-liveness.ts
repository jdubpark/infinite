import { spriteCensus, type SpriteCensusSource } from "../process-census.js";
import { isWorkerStateLive } from "../session-listing.js";
import { TeamError } from "../team-workspace.js";
import type { Session, WorkerState } from "../types.js";
import type { LaunchOwner } from "./launch-store.js";
import type { SpriteLedger } from "./ledger.js";
import type { SpriteRecord } from "./types.js";

export async function assertHostRuntime(session: Pick<Session, "team" | "runtime">, sprites?: SpriteCensusSource) {
  if (session.runtime?.transport !== "sprite") return;
  const result = await spriteCensus(session.runtime, sprites, session.team);
  throw new TeamError(409, "runtime-not-retirable", result === "gone"
    ? "The member Sprite is gone."
    : "The member Sprite's status is unknown. The host cannot retire it as a local process.");
}

type Row = Omit<WorkerState, "screen"> & Pick<Session, "team">;

function live<T extends boolean | Promise<boolean>>(
  session: Row, probeLocal: boolean, sprite: (runtime: Extract<Row["runtime"], { transport: "sprite" }>) => T,
) {
  if (session.status === "running" || session.status === "starting") return true;
  if (session.status === "exited") return false;
  if (session.runtime?.transport === "sprite") return sprite(session.runtime);
  return probeLocal && isWorkerStateLive({ ...session, screen: "" });
}

export async function liveSessions<T extends Row>(
  sessions: readonly T[], sprites?: SpriteCensusSource, probeLocal = true,
): Promise<T[]> {
  const active = await Promise.all(sessions.map(session => live(session, probeLocal, async runtime =>
    await spriteCensus(runtime, sprites, session.team) === "unknown")));
  return sessions.filter((_, index) => active[index]);
}

export function spriteAdmissionLive(
  session: Row,
  record: Pick<SpriteRecord, "state" | "owner">,
): boolean {
  if (record.owner.kind !== "team-member") return true;
  if (session.team && (record.owner.runId !== session.team.runId || record.owner.memberId !== session.team.memberId)) return true;
  return record.state !== "retiring" && record.state !== "deleted";
}

export function admissionSessions<T extends Row>(
  sessions: readonly T[],
  sprites?: Pick<SpriteCensusSource, "ledger">,
  probeLocal = true,
  checkSprite: typeof spriteAdmissionLive = spriteAdmissionLive,
): T[] {
  return sessions.filter(session => {
    const { runtime } = session;
    if (!sprites || runtime?.transport !== "sprite") return live(session, probeLocal, () => true);
    const record = sprites.ledger.get(runtime.sprite.name);
    if (!record) return false;
    return live(session, probeLocal, () => checkSprite(session, record));
  });
}

type IdentifiedRow = Row & { id: string };

export function sessionSlotCount(
  listed: readonly IdentifiedRow[], unreadable: readonly IdentifiedRow[], pending: ReadonlyMap<string, LaunchOwner | undefined>,
  sprites?: { ledger: Pick<SpriteLedger, "get" | "activeRecords"> }, attaching?: LaunchOwner,
  checkSprite: typeof spriteAdmissionLive = spriteAdmissionLive,
) {
  const active = new Set(pending.keys());
  for (const row of [...admissionSessions(listed, sprites, false, checkSprite), ...admissionSessions(unreadable, sprites, true, checkSprite)])
    active.add(row.id.toLowerCase());
  if (!sprites) return active.size;
  const attached = new Map<string, Row["team"]>();
  for (const { runtime, team } of [...listed, ...unreadable])
    if (runtime?.transport === "sprite") attached.set(runtime.sprite.name, team);
  const reserved = [...pending.values(), attaching];
  let recovered = 0;
  for (const { name, state, owner } of sprites.ledger.activeRecords()) {
    if (owner.kind !== "team-member" || (state !== "creating" && state !== "live")) continue;
    const team = attached.get(name);
    if (attached.has(name) && (!team || team.runId === owner.runId && team.memberId === owner.memberId)) continue;
    if (!reserved.some(item => item && item.runId === owner.runId && item.memberId === owner.memberId)) recovered++;
  }
  return active.size + recovered;
}
