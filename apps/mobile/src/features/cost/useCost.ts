import { useState } from "react";
import * as Crypto from "expo-crypto";
import { repairLoopsPath, type RepairLoopReport } from "@infinite/attention/repair-metrics";
import { api, connectionKey, type Connection } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { deviceTz, ratingConfirmed, ratingFailure, ratingRequest, ratingTarget, type DailySeries, type ModelsScorecard, type ProjectCost, type ProjectsList, type RatingRequest, type RatingTask, type UsageOverview } from "./model";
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

const pendingRatings = new Map<string, RatingRequest>();

export function useTaskRating(connection: Connection, teamId: string, onRecorded: () => void) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  function forTask(task: RatingTask, fresh: boolean) {
    const target = ratingTarget(connectionKey(connection), teamId, task);
    async function onRate(score: RatingRequest["score"]) {
      if (busy || !fresh || !target) return;
      setBusy(target.key);
      setError(null);
      try {
        const request = ratingRequest(pendingRatings.get(target.key), score, Crypto.randomUUID);
        pendingRatings.set(target.key, request);
        const receipt = await api(connection, `/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(target.id)}/rating`, {
          method: "POST", body: request,
        });
        if (!ratingConfirmed(target, request, receipt)) {
          setError({ key: target.key, message: "The host did not confirm this task revision and score. Refresh the team before retrying." });
          return;
        }
        if (pendingRatings.get(target.key) === request) pendingRatings.delete(target.key);
        onRecorded();
      } catch (failure) { setError({ key: target.key, message: ratingFailure(failure) }); }
      finally { setBusy(""); }
    }
    return {
      busy: busy === target?.key,
      error: !target ? "The host did not provide a task revision." : error?.key === target.key ? error.message : "",
      onRate,
      disabled: !fresh || !target || Boolean(busy),
    };
  }
  return { forTask };
}
