import { useRef, useState } from "react";
import * as Crypto from "expo-crypto";
import { repairLoopsPath, type RepairLoopReport } from "@infinite/attention/repair-metrics";
import { api, type Connection } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { deviceTz, ratingFailure, ratingRequest, type DailySeries, type ModelsScorecard, type ProjectCost, type ProjectsList, type RatingRequest, type UsageOverview } from "./model";
import { refusedRepairLoad, type RepairLoad } from "./repair-model";

const tz = () => `tz=${encodeURIComponent(deviceTz())}`;

export function useUsageOverview(connection: Connection) {
  return usePoll(() => api<UsageOverview>(connection, "/usage"), 10000, [connection]);
}
export function useDaily(connection: Connection, project?: string) {
  const query = `?days=30&${tz()}${project ? `&project=${encodeURIComponent(project)}` : ""}`;
  return usePoll(() => api<DailySeries>(connection, `/usage/daily${query}`), 30000, [connection, project]);
}
export function useProjects(connection: Connection) {
  return usePoll(() => api<ProjectsList>(connection, `/usage/projects?${tz()}`), 30000, [connection]);
}
export function useProject(connection: Connection, id: string) {
  return usePoll(() => api<ProjectCost>(connection, `/usage/projects/${encodeURIComponent(id)}?${tz()}`), 10000, [connection, id]);
}
export function useModels(connection: Connection, role: string) {
  const query = `?role=${encodeURIComponent(role)}`;
  return usePoll(() => api<ModelsScorecard>(connection, `/usage/models${query}`), 30000, [connection, role]);
}

export function useRepairLoops(connection: Connection, projectId?: string) {
  return usePoll<RepairLoad>(async () => {
    try {
      return { kind: "report", report: await api<RepairLoopReport>(connection, repairLoopsPath({ projectId })) };
    } catch (failure) {
      const refused = refusedRepairLoad(failure);
      if (refused) return refused;
      throw failure;
    }
  }, 30000, [connection, projectId]);
}

export function useTaskRating(connection: Connection, teamId: string, onRecorded: () => void) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const pending = useRef(new Map<string, RatingRequest>());
  async function rate(taskId: string, score: RatingRequest["score"]) {
    if (busy) return;
    setBusy(taskId); setError("");
    try {
      const request = ratingRequest(pending.current.get(taskId), score, Crypto.randomUUID);
      pending.current.set(taskId, request);
      await api(connection, `/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/rating`, {
        method: "POST", body: request,
      });
      pending.current.delete(taskId);
      onRecorded();
    } catch (failure) { setError(ratingFailure(failure)); }
    finally { setBusy(""); }
  }
  return { rate, busy, error: busy ? null : error };
}
