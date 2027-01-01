import type { ProductGoal } from "./goal-types.js";
import type { TeamService } from "./teams.js";
import { TeamError } from "./teams.js";
import { HALT_CENSUS_MS } from "./team-command-fence.js";

export type WaitingControl = {
  action: "pause" | "resume" | "cancel" | "steer";
  teamId: string;
  text?: string;
  halt?: { token: string; reason: string };
  waiting?: true;
};
type Body = { requestId: string; revision: number };
type Holder = { control?: WaitingControl; goal: Pick<ProductGoal, "reason" | "status"> };
type Sink = { event(text: string): void; save(): void };

export async function deliverControl(teams: TeamService, control: WaitingControl, body: Body) {
  if (control.action === "steer") await teams.steer(control.teamId, { ...body, text: control.text! }, undefined, HALT_CENSUS_MS);
  else if (control.action === "pause" && control.halt) await teams.haltPauseChild(control.teamId, control.halt.token, control.halt.reason);
  else if (control.action === "resume" && control.text !== undefined) await teams.reconcileDelivery(control.teamId, { ...body, text: control.text }, "send");
  else if (control.action === "resume") await teams.resume(control.teamId, body, undefined, HALT_CENSUS_MS);
  else await teams[control.action as "pause" | "cancel"](control.teamId, body);
}

export async function checkInterruptedDelivery(teams: TeamService, teamId: string | undefined, { requestId, text }: { requestId: string; text?: string }) {
  const held = teamId === undefined ? undefined : teams.interruptedDelivery(teamId);
  if (held && (text === undefined || !held.confirmable)) throw new TeamError(409, "delivery-reconciliation-required", held.reason);
  if (text === undefined) return;
  if (teamId === undefined || !held) throw new TeamError(409, "delivery-reconciliation-unavailable", "No delivery of this goal waits for your text. Resume the goal without text.");
  await teams.reconcileDelivery(teamId, { requestId, revision: teams.get(teamId).revision, text }, "check");
}

export function keepInterruptedRun(teams: TeamService, goal: Holder["goal"], teamId: string) {
  const held = goal.status === "paused" ? teams.interruptedDelivery(teamId) : undefined;
  if (held) goal.reason = held.reason;
  return held !== undefined;
}

export function pauseUnsentText(stored: Holder) {
  if (stored.control?.action !== "resume" || stored.control.text === undefined) return;
  stored.control = undefined;
  stored.goal.status = "paused";
}

export function supersedeWaiting(stored: Holder, by: string, sink: Pick<Sink, "event">) {
  const control = stored.control;
  if (!control?.waiting) return;
  stored.control = undefined;
  sink.event(control.action === "steer"
    ? `${by} replaced the goal's steer that waited for its team. The direction stays in the goal's steering; the team did not receive it.`
    : `${by} replaced the goal's ${control.action} that waited for its team.`);
}

export function dropLateSteer(stored: Holder, error: TeamError, sink: Sink) {
  if (stored.control?.action !== "steer" || error.code !== "delivery-reconciliation-required") return false;
  if (stored.control.waiting) stored.goal.reason = undefined;
  stored.control = undefined;
  sink.event("The goal's active run had already started its delivery, so it did not receive the direction. The direction stays in the goal's steering. If another run starts, it reads it.");
  sink.save();
  return true;
}

export function holdForStoppedCommand(stored: Holder, control: WaitingControl, error: TeamError, sink: Sink) {
  if (error.code !== "team-command-running") return false;
  control.waiting = true;
  const reason = `The goal's ${control.action} waits for its team. ${error.message}`;
  if (stored.goal.reason === reason) return true;
  stored.goal.reason = reason;
  sink.event(reason);
  sink.save();
  return true;
}
