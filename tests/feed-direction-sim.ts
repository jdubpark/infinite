import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { OperationReconciler, prepareOperation, type OperationLookupResponse, type PreparedOperation } from "@infinite/remote";
import { FEED_OWNER_PROFILE_ID, type FeedCreatePostRequest, type FeedLinkedEntity, type FeedPostView } from "@infinite/attention/feed";
import type { OperationReceiptStore } from "../packages/host/src/evidence/operation-receipts.js";
import type { EvidenceStore } from "../packages/host/src/evidence/store.js";
import type { FeedControls, FeedEngine } from "../packages/host/src/feed-engine.js";
import type { FeedStore } from "../packages/host/src/feed-store.js";
import { runWithOperationContext } from "../packages/host/src/operation-context.js";
import {
  lookupSealedEntityOperation, matchOrMigrateSealedReceipt, putSealedReceipt, SEALED_RECEIPT_LIMIT, type SealedReceiptsMap,
} from "../packages/host/src/operation-receipt-helpers.js";
import { lookupOperation, type OperationRoutesDeps } from "../packages/host/src/operation-routes.js";
import { TeamError } from "../packages/host/src/team-workspace.js";

export const DIRECTION_FAULTS = ["accepted", "refused", "busy", "unsaved", "saved", "stopped-before", "stopped-refused", "stopped-saved"] as const;
export type DirectionFault = typeof DIRECTION_FAULTS[number];
export const DIRECTION_INVARIANTS = [
  "refusal-closes-request", "unknown-stays-pending", "direction-applies-once", "stop-leaves-an-answer",
] as const;
export type DirectionInvariant = typeof DIRECTION_INVARIANTS[number];
export type DirectionSystem = { engine: FeedEngine; evidence: EvidenceStore; receipts: OperationReceiptStore };
type Check = (name: DirectionInvariant, verify: () => void) => void;
type Steer = { requestId: string; revision: number; text: string };
type GoalLink = Extract<FeedLinkedEntity, { kind: "goal" }>;

const SUBJECT = "phone";
const OUTCOMES: Record<DirectionFault, Direction["outcome"]> = {
  accepted: "applied", refused: "refused", busy: "refused", unsaved: "unknown", saved: "recorded",
  "stopped-before": "stopped", "stopped-refused": "stopped", "stopped-saved": "recorded",
};
export const stopsHost = (fault: DirectionFault) => fault.startsWith("stopped-");

export class DirectedGoal {
  revision = 1;
  running = true;
  fault: DirectionFault = "accepted";
  receipts: SealedReceiptsMap = {};
  rollBack = (before: SealedReceiptsMap, _requestId: string) => { this.receipts = before; };
  readonly texts: string[] = [];
  private recorded = 0;
  constructor(readonly link: GoalLink, readonly postId: string, private readonly stopHost: () => void) {}

  get id() { return this.link.id; }
  get full() { return Object.keys(this.receipts).length >= SEALED_RECEIPT_LIMIT; }

  view() { return { id: this.id, projectId: "rehearsal", revision: this.revision, status: this.running ? "running" : "paused" }; }

  setRunning(running: boolean) {
    if (this.running === running) return;
    this.running = running;
    this.revision++;
  }

  steer(input: Steer) {
    if (this.fault === "stopped-before") {
      this.stopHost();
      throw new Error("The host stopped before the goal read the direction.");
    }
    if (matchOrMigrateSealedReceipt(this.receipts, input.requestId, input.text, "steer", this.revision, "This ID belongs to another action.")) return;
    if (this.fault === "refused" || this.fault === "stopped-refused") this.setRunning(false);
    if (this.fault === "stopped-refused") this.stopHost();
    if (!this.running) throw new TeamError(409, "goal-not-running", "Resume the goal before sending direction.");
    if (this.fault === "busy") throw new TeamError(409, "goal-control-pending", "The previous goal action is still being applied.");
    if (input.revision !== this.revision) throw new TeamError(409, "stale-goal-revision", "The goal changed.");
    if (this.fault === "unsaved") throw new TeamError(503, "write-failed", "The host could not confirm the goal record.");
    this.record(input.requestId, input.text);
    this.texts.push(input.text);
    if (this.fault === "saved") throw new TeamError(409, "goal-control-pending", "The goal failed after it saved the direction.");
    if (this.fault === "stopped-saved") this.stopHost();
  }

  private record(requestId: string, digest: string) {
    this.revision++;
    putSealedReceipt(this.receipts, requestId, {
      digest, action: "steer", revision: this.revision, at: new Date(1_700_000_000_000 + this.recorded++).toISOString(),
    });
  }

  crowd(requestAt: (index: number) => string) {
    for (let index = 0; index < SEALED_RECEIPT_LIMIT; index++) this.record(requestAt(index), `other-${index}`);
    const before = { ...this.receipts }, failed = requestAt(SEALED_RECEIPT_LIMIT);
    this.record(failed, "failed");
    this.rollBack(before, failed);
  }

  lookupOperation(operationId: string) {
    const at = new Date(0).toISOString();
    return lookupSealedEntityOperation({
      targetKind: "goal", targetId: this.id, operationId,
      record: { id: this.id, revision: this.revision, createdAt: at, updatedAt: at, fingerprint: "goal", receipts: this.receipts },
    });
  }
}

export const DIRECTION_MUTANTS: {
  name: string;
  invariant: DirectionInvariant;
  mutate?: (store: FeedStore, databasePath: string) => void;
  controls?: (host: FeedControls) => void;
  goal?: (goal: DirectedGoal) => void;
}[] = [
  {
    invariant: "refusal-closes-request", name: "a closed request keeps its pending receipt",
    mutate(_, path) {
      const db = new DatabaseSync(path);
      db.exec(`CREATE TRIGGER IF NOT EXISTS keep_pending_receipt BEFORE DELETE ON operation_receipts
        BEGIN SELECT RAISE(IGNORE); END;`);
      db.close();
    },
  },
  {
    invariant: "unknown-stays-pending", name: "a failed save reaches the feed as a refusal",
    controls({ goals }) {
      const steer = goals.steer;
      goals.steer = (...args) => steer(...args).catch(() => { throw new TeamError(409, "goal-not-running", "Refused."); });
    },
  },
  {
    invariant: "direction-applies-once", name: "the feed overlooks the receipt of the goal",
    controls({ goals }) {
      goals.lookupOperation = (id, operationId) => ({ found: false, operationId, target: { kind: "goal", id }, entityExists: true });
    },
  },
  {
    invariant: "direction-applies-once", name: "a full receipt list counts as proof",
    controls({ goals }) {
      const lookup = goals.lookupOperation;
      goals.lookupOperation = (...args) => ({ ...lookup(...args), receiptsFull: undefined });
    },
  },
  {
    invariant: "direction-applies-once", name: "a rolled back action leaves a full receipt list one short",
    goal(goal) {
      goal.rollBack = (_, requestId) => { delete goal.receipts[requestId]; };
    },
  },
  {
    invariant: "stop-leaves-an-answer", name: "a new host process ignores the requests of the last one",
    mutate(store) {
      const useTargets = store.useTargets.bind(store);
      store.useTargets = targets => {
        let starting = true;
        useTargets({ ...targets, goals: {
          lookupOperation: (...args) => ({ ...targets.goals.lookupOperation(...args), ...(starting ? { entityExists: false } : {}) }),
        } });
        starting = false;
      };
    },
  },
];

type Direction = {
  goal: DirectedGoal;
  input: FeedCreatePostRequest;
  prepared: PreparedOperation;
  phone: OperationReconciler;
  outcome: "applied" | "recorded" | "unknown" | "refused" | "stopped";
  closed: boolean;
};

export class DirectedGoals {
  readonly goals: DirectedGoal[] = [];
  readonly sent: Direction[] = [];
  restartedSinceCheck = false;

  add(link: GoalLink, postId: string, stopHost: () => void) { this.goals.push(new DirectedGoal(link, postId, stopHost)); }
  get current() { return this.goals.at(-1)!; }

  host() {
    const find = (id: string) => {
      const goal = this.goals.find(item => item.id === id);
      if (!goal) throw new TeamError(404, "goal-not-found", "This goal does not exist.");
      return goal;
    };
    return {
      goals: {
        get: (id: string) => find(id).view(),
        steer: async (id: string, input: Steer) => find(id).steer(input),
        lookupOperation: (id: string, operationId: string) => find(id).lookupOperation(operationId),
      },
    } as unknown as FeedControls;
  }

  write(requestId: string, body: string): Direction {
    const goal = this.current;
    const input: FeedCreatePostRequest = {
      requestId, replyToId: goal.postId, body, dispatchMode: "steer", expectedTarget: { kind: "goal", id: goal.id },
    };
    const prepared = prepareOperation({
      operationId: requestId, action: "create-post", method: "POST", path: "/feed/posts",
      target: { kind: "feed-post", id: requestId }, body: { ...input },
    });
    const direction: Direction = { goal, input, prepared, phone: new OperationReconciler(prepared), outcome: "stopped", closed: false };
    this.sent.push(direction);
    return direction;
  }

  draft({ goal, input }: Direction) {
    return {
      authorId: FEED_OWNER_PROFILE_ID, kind: "reply", authority: "owner-direction", stance: "neutral", body: input.body,
      parentId: goal.postId, linkedEntity: goal.link, sourceKey: `compose:${input.requestId}`,
    } as const;
  }

  async send(direction: Direction, fault: DirectionFault, { engine }: DirectionSystem): Promise<FeedPostView | undefined> {
    const { goal, input, prepared, phone } = direction;
    goal.setRunning(true);
    goal.fault = fault;
    direction.closed = false;
    phone.beginDispatch();
    const context = {
      operationId: input.requestId, requestDigest: prepared.requestDigest, action: prepared.action, target: prepared.target,
      subject: SUBJECT, role: "owner",
    };
    const result = runWithOperationContext(context, () => engine.createOwnerPost("owner", input));
    phone.recordResponse({ status: "indeterminate", code: "delivery-unknown", message: "The answer was lost." });
    direction.outcome = OUTCOMES[fault];
    if (fault === "accepted") return (await result).post;
    await assert.rejects(result);
    direction.closed = direction.outcome === "refused" && !goal.full;
  }

  restarted() {
    this.restartedSinceCheck = true;
    for (const direction of this.sent) {
      if (direction.closed || direction.outcome === "applied" || direction.outcome === "recorded") continue;
      direction.outcome = "stopped";
      direction.closed = !direction.goal.full;
    }
  }

  private lookup({ input, prepared }: Pick<Direction, "input" | "prepared">, { evidence, receipts }: DirectionSystem): OperationLookupResponse {
    const deps = { evidence, receipts } as unknown as OperationRoutesDeps;
    return lookupOperation(deps, "feed-post", input.requestId, input.requestId, prepared.requestDigest, SUBJECT, "owner");
  }

  reconcile({ phone, outcome, closed, ...direction }: Direction, system: DirectionSystem): boolean {
    if (phone.state === "HeldUncertain") phone.beginReconcile();
    if (phone.state === "Reconciling") phone.applyReconciliation(this.lookup(direction, system));
    assert.equal(phone.state, outcome === "applied" ? "Settled" : closed ? "Replayable" : "HeldUncertain", outcome);
    return closed;
  }

  verify(system: DirectionSystem, check: Check) {
    this.restartedSinceCheck = false;
    for (const direction of this.sent) {
      const { goal, input, outcome, closed } = direction;
      const answer = this.lookup(direction, system);
      const pending = () => assert.equal(answer.found && answer.digestMatches && answer.state, "intent-pending", outcome);
      const settled = () => closed ? assert.deepEqual(answer, {
        found: false, operationId: input.requestId, target: direction.prepared.target, entityExists: false,
      }) : pending();
      check("direction-applies-once", () => {
        const applied = outcome === "applied" || outcome === "recorded";
        assert.equal(goal.texts.filter(text => text === input.body).length, Number(applied), outcome);
        if (outcome === "applied") assert.equal(answer.found && answer.state, "applied");
        if (outcome === "recorded") pending();
      });
      if (outcome === "refused") check("refusal-closes-request", settled);
      if (outcome === "unknown") check("unknown-stays-pending", pending);
      if (outcome === "stopped") check("stop-leaves-an-answer", settled);
    }
  }
}
