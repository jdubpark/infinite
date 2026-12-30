import type { WorkbenchApi } from "../state/types.js";
import type { SwarmContext, SwarmRow, SwarmTouches } from "../views/swarm-rows.js";
import { readErrorText } from "./runner-helpers.js";

const PARALLEL_READS = 4;

export async function loadSwarmContext(api: WorkbenchApi, rows: readonly SwarmRow[], signal: AbortSignal, last?: SwarmContext): Promise<SwarmContext> {
  const areas = { ...last?.areas }, touches: Record<string, SwarmTouches> = {}, sources = new Map<string, () => Promise<void>>();
  const read = <T>(kind: string, id: string, part: string) => api.json<T>(`/${kind}/${encodeURIComponent(id)}/${part}`, undefined, signal);
  let problem: string | undefined;
  for (const { unit, agents } of rows) for (const { id, sessionId = id, projectId } of agents) {
    if (!projectId) continue;
    if (!areas[projectId]) sources.set(`map/${projectId}`, async () => {
      const map = await read<{ areas?: readonly { id: string }[] }>("projects", projectId, "graph/map");
      if (map.areas) areas[projectId] = new Set(map.areas.map(area => area.id));
    });
    sources.set(unit?.id ?? sessionId, async () => {
      const seen = unit ? (await read<{ members: readonly SwarmTouches[] }>("teams", unit.id, "context")).members : [await read<SwarmTouches>("sessions", sessionId, "context")];
      for (const member of seen) touches[member.sessionId] = member;
    });
  }
  const waiting = sources.values();
  await Promise.all(Array.from({ length: PARALLEL_READS }, async () => {
    for (const source of waiting) {
      if (signal.aborted) return;
      await source().catch((error: unknown) => { problem ??= readErrorText(error); });
    }
  }));
  return { areas, touches, problem };
}
