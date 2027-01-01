import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import * as Crypto from "expo-crypto";
import { repairLoopsPath, type RepairLoopReport } from "@infinite/attention/repair-metrics";
import { api, connectionKey, type Connection } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { deviceTz, ratingConfirmed, ratingFailure, ratingRefused, ratingRequest, ratingTarget, type DailySeries, type ModelsScorecard, type ProjectCost, type ProjectsList, type RatingRequest, type RatingTarget, type RatingTask, type UsageOverview } from "./model";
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

type RatingState = { request: RatingRequest; baseline: string | null; busy: boolean; refused?: boolean };
let ratings = new Map<string, RatingState>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(key: string, state?: RatingState) {
  ratings = new Map(ratings);
  if (state) ratings.set(key, state); else ratings.delete(key);
  listeners.forEach(listener => listener());
}

export function observeRating(key: string, baseline: string) {
  const current = ratings.get(key);
  if (!current || current.baseline === baseline || current.baseline === null) return;
  publish(key, current.busy ? { ...current, baseline: null } : undefined);
}

function beginRating({ key, baseline, revision }: RatingTarget, sendRevision: boolean, score: RatingRequest["score"]) {
  const current = ratings.get(key);
  if (current?.busy) return;
  const request = ratingRequest(current, baseline, sendRevision ? revision : undefined, score, Crypto.randomUUID);
  publish(key, { request, baseline, busy: true });
  return request;
}

export function useTaskRating(connection: Connection, teamId: string, sendRevision: boolean, onRecorded: () => void) {
  const snapshot = useSyncExternalStore(subscribe, () => ratings);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [error, setError] = useState<{ request: RatingRequest; message: string } | null>(null);
  function forTask(task: RatingTask, fresh: boolean) {
    const target = ratingTarget(connectionKey(connection), teamId, task);
    const state = target ? snapshot.get(target.key) : undefined;
    const busy = Boolean(state?.busy);
    async function onRate(score: RatingRequest["score"]) {
      if (!mounted.current || busy || !fresh || !target) return;
      const held = ratings.get(target.key)?.request;
      const request = beginRating(target, sendRevision, score);
      if (!request) return;
      setError(null);
      let message = "", refused = false;
      try {
        const receipt = await api(connection, `/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(target.id)}/rating`, {
          method: "POST", body: request,
        });
        if (!ratingConfirmed(target, request, receipt)) {
          message = "The host did not confirm this task revision and score. Refresh the team before retrying.";
        }
      } catch (failure) { message = ratingFailure(failure); refused = ratingRefused(failure, request === held); }
      const current = ratings.get(target.key);
      if (current?.request !== request || !current.busy) return;
      publish(target.key, message && current.baseline !== null ? { ...current, busy: false, refused } : undefined);
      if (!mounted.current) return;
      if (message) setError({ request, message });
      else onRecorded();
    }
    return {
      freshTarget: fresh ? target : null,
      busy,
      error: !target ? "The host did not provide a task revision." : error && error.request === state?.request ? error.message : "",
      onRate,
      disabled: !fresh || !target || busy,
    };
  }
  return { forTask };
}
