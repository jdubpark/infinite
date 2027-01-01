import { currentOperationContext } from "./operation-context.js";
import { ceilingOf } from "./goal-cycle-usage.js";
import { withValidGoalDigest, type GoalDigestOrigin } from "./goal-cycle-digest.js";
import { maxExtensionFailures } from "./goal-reasons.js";
import { goalExtendSchema, type ProductGoal } from "./goal-types.js";
import { assertGoalExtensionOwner, putSealedReceipt, type SealedReceiptEntry } from "./operation-receipt-helpers.js";
import { digest, timestamp } from "./team-kernel.js";
import { TeamError } from "./team-workspace.js";
import type { TeamService } from "./teams.js";

type Action = { requestId: string; revision: number };
export type GoalExtensionIntent = Action & { minutes: number; fingerprint: string; teamId?: string; targetDeadlineAt?: string; targetCeilingAt?: string; failures?: number; requestDigest?: string; subject?: string; role?: string };
type ExtensionRecord = {
  goal: ProductGoal;
  receipts: Record<string, SealedReceiptEntry>;
  launch?: unknown;
  extensionIntent?: GoalExtensionIntent;
  digestOrigin?: GoalDigestOrigin;
};
export type ExtensionHost<T extends ExtensionRecord> = {
  readonly teams: Pick<TeamService, "goalExtension" | "extendGoalTime">;
  enqueue<R>(id: string, task: () => R | Promise<R>): Promise<R>;
  record(id: string): T;
  commit(stored: T, mutate: (draft: T) => void): void;
  save(stored: T): void;
  event(stored: T, text: string): void;
  replay(stored: T, action: string, body: Action): boolean;
  validateAction(stored: T, body: Action): void;
};

export class GoalExtensions<T extends ExtensionRecord> {
  constructor(private readonly host: ExtensionHost<T>) {}
  private async finish(stored: T, intent: GoalExtensionIntent) {
    try {
      let effective = intent.teamId ? this.host.teams.goalExtension(intent.teamId, intent.requestId) : undefined;
      if (!effective) {
        this.validate(stored, intent);
        if (intent.teamId !== stored.goal.activeTeamId) throw new TeamError(409, "goal-extension-stale", "The active team changed before the time extension could be applied.");
        const target = intent.targetDeadlineAt && intent.targetCeilingAt
          ? { deadlineAt: intent.targetDeadlineAt, ceilingAt: intent.targetCeilingAt } : undefined;
        if (intent.teamId) effective = await this.host.teams.extendGoalTime(intent.teamId, intent.requestId, intent.minutes, stored.goal.deadlineAt, ceilingOf(stored.goal), target);
        else {
          if (!target) throw new TeamError(409, "goal-extension-pending", "The pending time extension has no recorded target.");
          effective = { ...target, stopReason: undefined };
        }
      }
      const next = structuredClone(stored), goal = next.goal;
      const wasDeadlineStopped = goal.stopReason === "deadline" || effective.stopReason === "deadline";
      goal.deadlineAt = new Date(Math.max(Date.parse(goal.deadlineAt), Date.parse(effective.deadlineAt))).toISOString();
      goal.ceilingAt = new Date(Math.max(Date.parse(ceilingOf(goal)), Date.parse(effective.ceilingAt), Date.parse(goal.deadlineAt))).toISOString();
      if (goal.revision === intent.revision) {
        if (goal.status === "limit-reached" && wasDeadlineStopped) { goal.status = "running"; goal.reason = undefined; }
        if (wasDeadlineStopped && intent.teamId) goal.deadlineContinuation = true;
        else if (!intent.teamId) goal.deadlineContinuation = false;
        if (goal.stopReason === "deadline") goal.stopReason = undefined;
      }
      goal.revision++; putSealedReceipt(next.receipts, intent.requestId, { digest: intent.fingerprint, action: "extend", revision: goal.revision, at: timestamp(), ...(intent.requestDigest ? { requestDigest: intent.requestDigest } : {}), ...(intent.subject ? { subject: intent.subject } : {}), ...(intent.role ? { role: intent.role } : {}) });
      if (intent.failures) this.host.event(next, "The pending time extension recovered successfully.");
      this.host.event(next, `The owner extended the time limit by ${intent.minutes} minutes.`);
      next.extensionIntent = undefined;
      this.host.save(next); Object.assign(stored, next);
      return withValidGoalDigest(goal, next.digestOrigin);
    } catch (error) {
      if (error instanceof TeamError) {
        stored.extensionIntent = undefined;
        this.host.event(stored, `The time extension was ${intent.failures ? "abandoned" : "rejected"}: ${error.message}`);
      } else {
        intent.failures = (intent.failures ?? 0) + 1;
        if (intent.failures === 1) this.host.event(stored, `The time extension could not be recorded. Recovery will retry, up to ${maxExtensionFailures} failed attempts; goal controls remain available.`);
        if (intent.failures >= maxExtensionFailures) {
          const applied = intent.teamId && this.host.teams.goalExtension(intent.teamId, intent.requestId);
          if (!applied) stored.extensionIntent = undefined;
          if (intent.failures === maxExtensionFailures) this.host.event(stored, applied
            ? `Automatic time extension recovery was abandoned after ${maxExtensionFailures} failed attempts. The team receipt is retained; retry the same request to reconcile it.`
            : `The time extension was abandoned after ${maxExtensionFailures} failed attempts. Submit a new extension request to try again.`);
        }
      }
      this.host.save(stored);
      throw error;
    }
  }
  private validate(stored: T, body: Action) {
    const goal = stored.goal;
    this.host.validateAction(stored, body);
    const timeStopped = goal.status === "limit-reached" && goal.stopReason === "deadline";
    if (!timeStopped && !["running", "needs-input", "paused"].includes(goal.status)) throw new TeamError(409, "goal-not-extendable", "Only a goal that reached its time limit, or one still running, can be extended.");
    if (goal.standing && !goal.activeTeamId) throw new TeamError(409, "goal-not-extendable", "A standing goal has no time limit between cycles. An extension applies to the current cycle only.");
    if (stored.launch) throw new TeamError(409, "goal-launch-pending", "The next feature is being attached. Retry the extension after it appears.");
  }
  async recover(stored: T) {
    if (!stored.extensionIntent || (stored.extensionIntent.failures ?? 0) >= maxExtensionFailures) return;
    try { await this.finish(stored, stored.extensionIntent); }
    catch { }
  }
  extend(id: string, input: Action & { minutes: number }) {
    const body = goalExtendSchema.parse(input);
    return this.host.enqueue(id, async () => {
      const stored = this.host.record(id), goal = stored.goal;
      const fingerprint = digest({ action: "extend", ...body });
      if (stored.extensionIntent) {
        if (stored.extensionIntent.requestId.toLowerCase() !== body.requestId.toLowerCase() || stored.extensionIntent.fingerprint !== fingerprint)
          throw new TeamError(409, "goal-extension-pending", "The previous time extension is still being applied.");
        assertGoalExtensionOwner(stored.extensionIntent, body.requestId);
        return this.finish(stored, stored.extensionIntent);
      }
      if (this.host.replay(stored, "extend", body)) return withValidGoalDigest(goal, stored.digestOrigin);
      this.validate(stored, body);
      const ctx = currentOperationContext();
      const intent: GoalExtensionIntent = { ...body, fingerprint, ...(goal.activeTeamId ? { teamId: goal.activeTeamId } : {}), ...(ctx?.operationId === body.requestId.toLowerCase() ? { ...(ctx.requestDigest ? { requestDigest: ctx.requestDigest } : {}), ...(ctx.subject ? { subject: ctx.subject } : {}), ...(ctx.role ? { role: ctx.role } : {}) } : {}) };
      if (!intent.teamId) {
        intent.targetDeadlineAt = new Date(Math.max(Date.now(), Date.parse(goal.deadlineAt)) + body.minutes * 60000).toISOString();
        intent.targetCeilingAt = new Date(Math.max(Date.parse(ceilingOf(goal)), Date.parse(intent.targetDeadlineAt))).toISOString();
      }
      this.host.commit(stored, draft => { draft.extensionIntent = intent; });
      return this.finish(stored, stored.extensionIntent!);
    });
  }
}
