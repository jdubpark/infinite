import type { WorkbenchApi } from "../state/types.js";
import type { SwarmContext, SwarmRow, SwarmTouches } from "../views/swarm-rows.js";
import { readHttpErrorStatus } from "./runner-helpers.js";

export async function loadSwarmContext(api: WorkbenchApi, rows: readonly SwarmRow[], signal: AbortSignal, last?: SwarmContext): Promise<SwarmContext> {
  const read = <T>(kind: string, id: string, part: string) => api.json<T>(`/${kind}/${encodeURIComponent(id)}/${part}`, undefined, signal).catch((error: unknown) => {
    const status = readHttpErrorStatus(error);
    if (status === 403 || status === 404) return undefined;
    throw error;
  });
  const areas: Record<string, ReadonlySet<string>> = {};
  const touches: Record<string, SwarmTouches> = {};
  for (const id of new Set(rows.flatMap(row => row.agents.flatMap(agent => agent.projectId ?? [])))) {
    const known = last?.areas[id];
    const map = known ? undefined : await read<{ areas?: readonly { id: string }[] }>("projects", id, "graph/map");
    const found = known ?? (map?.areas && new Set(map.areas.map(area => area.id)));
    if (found) areas[id] = found;
  }
  for (const { unit, agents } of rows) {
    if (unit?.live) {
      const team = await read<{ members: readonly SwarmTouches[] }>("teams", unit.id, "context");
      for (const member of team?.members ?? []) touches[member.sessionId] = member;
    } else if (!unit) for (const agent of agents) {
      const session = await read<SwarmTouches>("sessions", agent.sessionId ?? agent.id, "context");
      if (session) touches[session.sessionId] = session;
    }
  }
  return { areas, touches };
}
