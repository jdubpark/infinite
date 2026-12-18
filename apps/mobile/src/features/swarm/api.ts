import { api, ApiError, type Connection } from "../../api/client";
import type { CodeMap, SessionTouches, TeamTouches } from "./areas";
import type { MachineResources } from "./resources";

export const NOT_SHARED = "not-shared" as const;
export type Shared<T> = T | typeof NOT_SHARED;

const refused = (error: unknown) => error instanceof ApiError && (error.status === 403 || error.status === 404);

async function shared<T>(connection: Connection, path: string): Promise<Shared<T>> {
  try {
    return await api<T>(connection, path);
  } catch (error) {
    if (refused(error)) return NOT_SHARED;
    throw error;
  }
}

export const readResources = (connection: Connection) => shared<MachineResources>(connection, "/machine/resources");
export const readCodeMap = (connection: Connection, projectId: string) => shared<CodeMap>(connection, `/projects/${encodeURIComponent(projectId)}/graph/map`);
export const readTeamContext = (connection: Connection, teamId: string) => shared<TeamTouches>(connection, `/teams/${encodeURIComponent(teamId)}/context`);
export const readSessionContext = (connection: Connection, sessionId: string) => shared<SessionTouches>(connection, `/sessions/${encodeURIComponent(sessionId)}/context`);
