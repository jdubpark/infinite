import type {
  DecisionKeyInput,
  DeviceRole,
  FreshnessState,
  MutationKind,
  PromptOptionRole,
  PtyHandoffRequest,
  QueueDecision,
  QueueDecisionRecord,
  TuiDecisionQueueState,
} from "./types.js";

export const ANSWERED_RESTORE_READ = 5;
export const seenRevision = (prompt: { revision?: string }) => (prompt.revision === undefined ? {} : { revision: prompt.revision });
export const answerRevision = (decision: QueueDecision) => (decision.kind === "session" ? decision.prompt.revision : decision.revision);
export const DESTRUCTIVE_CONFIRM_PHRASE = "allow";
export const DECISION_DRIFT_NOTICE = "The selected decision changed. Review the latest state before answering.";

export type QueueSelectableOption = {
  value: string;
  label: string;
  sessionIndex?: number;
  role?: PromptOptionRole;
};

export type DecisionEligibilityContext = {
  role: DeviceRole;
  freshness: FreshnessState;
  promptAnswersEnabled?: boolean;
  targetLocked?: boolean;
  sessionStatus?: string;
  needsControl?: boolean;
  hasControlLease?: boolean;
  unseen?: boolean;
};

export type DecisionEligibility = {
  canAnswer: boolean;
  readOnly: boolean;
  terminalOnly: boolean;
  destructive: boolean;
  multiple: boolean;
  reason?: string;
};

export type DecisionSubmitRequest = {
  targetKey: string;
  decisionKey: string;
  decisionKind: QueueDecision["kind"];
  kind: MutationKind;
  path: string;
  answerPath: string;
  revision?: number;
  decisionId?: string;
  promptId?: number;
  answers: string[];
  confirmedDestructive: boolean;
  payload: Record<string, unknown>;
};

export type DecisionKeyResult = {
  state: TuiDecisionQueueState;
  handled: boolean;
  submit?: DecisionSubmitRequest;
  ptyHandoff?: PtyHandoffRequest;
  blockedReason?: string;
};

type AnswerMode = QueueDecisionRecord["answerMode"];

export function decisionChoices(
  options: readonly string[],
  recommended: readonly string[] = [],
  answerMode?: AnswerMode,
): string[] {
  const first = answerMode === "approval" && options.length > 0 ? [] : [...new Set(recommended)];
  return [...first, ...options.filter(option => !first.includes(option))];
}

export function formatDecisionAnswer(answers: readonly string[], answerMode?: AnswerMode): string {
  if (answerMode !== "multiple") return answers[0] ?? "";
  return answers.map((answer, index) => `${index + 1}. ${answer}`).join("\n");
}

export function stripApiPrefix(path: string): string {
  return path.startsWith("/api/") ? path.slice(4) : path;
}

export function decisionTargetKey(decisionKey: string): string {
  return `decision:${decisionKey}`;
}

export function isDestructiveSessionDecision(decision: QueueDecision | undefined): boolean {
  return decision?.kind === "session" && Boolean(decision.prompt.destructive);
}

export function isTerminalOnlyDecision(decision: QueueDecision | undefined): boolean {
  return decision?.kind === "session" && Boolean(decision.terminalOnly);
}

export function isAcceptOptionRole(role: PromptOptionRole | undefined): boolean {
  return role === "accept" || role === "accept-always";
}

export function canRoleAnswerDecision(role: DeviceRole, decision: QueueDecision | undefined): boolean {
  if (!decision) return false;
  if (role === "viewer") return false;
  if (decision.kind === "mission") return role === "owner";
  return role === "owner" || role === "controller";
}

export function evaluateDecisionEligibility(
  decision: QueueDecision | undefined,
  context: DecisionEligibilityContext,
): DecisionEligibility {
  const terminalOnly = isTerminalOnlyDecision(decision);
  const destructive = isDestructiveSessionDecision(decision);
  const multiple = Boolean(decision && decision.kind !== "session" && decision.decision.answerMode === "multiple");
  const readOnly = !canRoleAnswerDecision(context.role, decision);

  if (!decision) {
    return { canAnswer: false, readOnly: true, terminalOnly: false, destructive: false, multiple: false, reason: "No decision is selected." };
  }
  if (!context.freshness.mutationsAllowed) {
    return {
      canAnswer: false,
      readOnly,
      terminalOnly,
      destructive,
      multiple,
      reason: "Live feed is degraded or stale. Answers are locked until refreshed.",
    };
  }
  if (terminalOnly) {
    return {
      canAnswer: false,
      readOnly,
      terminalOnly: true,
      destructive,
      multiple,
      reason: "Answer this prompt in the session terminal.",
    };
  }
  if (readOnly) {
    return {
      canAnswer: false,
      readOnly: true,
      terminalOnly: false,
      destructive,
      multiple,
      reason: decision.kind === "mission" ? "Only the owner can answer mission decisions." : "A viewer cannot answer.",
    };
  }
  if (context.targetLocked) {
    return {
      canAnswer: false,
      readOnly: false,
      terminalOnly: false,
      destructive,
      multiple,
      reason: "An answer request is already pending for this decision.",
    };
  }
  if (decision.kind === "session") {
    if (context.promptAnswersEnabled === false) {
      return {
        canAnswer: false,
        readOnly: false,
        terminalOnly: false,
        destructive,
        multiple: false,
        reason: "This host does not accept session prompt answers from this client.",
      };
    }
    if (context.sessionStatus !== undefined && context.sessionStatus !== "running") {
      return {
        canAnswer: false,
        readOnly: false,
        terminalOnly: false,
        destructive,
        multiple: false,
        reason: "The session is not running.",
      };
    }
    if (context.needsControl && !context.hasControlLease) {
      return {
        canAnswer: false,
        readOnly: false,
        terminalOnly: false,
        destructive,
        multiple: false,
        reason: "Take control of the session before answering.",
      };
    }
  }
  if (context.unseen) {
    return { canAnswer: false, readOnly: false, terminalOnly: false, destructive, multiple, reason: DECISION_DRIFT_NOTICE };
  }
  return { canAnswer: true, readOnly: false, terminalOnly: false, destructive, multiple };
}

export function selectionShape(decision: QueueDecision | undefined): string {
  if (!decision) return "";
  if (decision.kind === "session") {
    return JSON.stringify([
      decision.prompt.id,
      decision.prompt.revision ?? "",
      Boolean(decision.terminalOnly),
      Boolean(decision.prompt.destructive),
      decision.prompt.destructive?.pattern ?? "",
      decision.prompt.options.map(option => [option.index, option.label, option.role]),
    ]);
  }
  return JSON.stringify([
    decision.revision,
    decision.decision.id,
    decision.decision.answerMode ?? "",
    decision.decision.options,
    decision.decision.recommendation?.answers ?? [],
  ]);
}

export function createTuiDecisionQueueState(decisions: readonly QueueDecision[] = []): TuiDecisionQueueState {
  return {
    decisions: [...decisions],
    activeKey: decisions[0]?.key,
    selectedAnswers: [],
    activeLeft: false,
    selectionResetNotice: null,
    destructiveConfirm: null,
    answeredHidden: {},
    readCount: 0,
  };
}

export function settleAnsweredRecord(
  hidden: Readonly<Record<string, number>>,
  read: number,
  listed: ReadonlySet<string>,
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [key, firstRead] of Object.entries(hidden)) {
    if (read < firstRead || (listed.has(key) && read < firstRead + ANSWERED_RESTORE_READ - 1)) {
      next[key] = firstRead;
    }
  }
  return next;
}

export function activeQueueDecision(state: TuiDecisionQueueState): QueueDecision | undefined {
  return state.activeKey ? state.decisions.find(decision => decision.key === state.activeKey) : undefined;
}

export function reconcileTuiDecisionQueue(
  state: TuiDecisionQueueState,
  incoming: readonly QueueDecision[],
): TuiDecisionQueueState {
  const readCount = state.readCount + 1;
  const listed = new Set(incoming.map(decision => decision.key));
  const answeredHidden = settleAnsweredRecord(state.answeredHidden, readCount, listed);
  const next = incoming.filter(decision => !Object.hasOwn(answeredHidden, decision.key));
  const previousIndex = Math.max(0, state.decisions.findIndex(decision => decision.key === state.activeKey));
  const current = state.activeKey ? next.find(decision => decision.key === state.activeKey) : undefined;
  const active = current ?? next[Math.min(previousIndex, Math.max(0, next.length - 1))];
  const moved = Boolean(state.activeKey && !current);
  const previous = state.activeKey ? state.decisions.find(decision => decision.key === state.activeKey) : undefined;
  const drifted = moved || selectionShape(previous) !== selectionShape(current);
  const hadDraftSelection = state.selectedAnswers.length > 0 || state.destructiveConfirm !== null;
  const selectionResetNotice = drifted
    ? (hadDraftSelection ? DECISION_DRIFT_NOTICE : state.selectionResetNotice)
    : state.selectionResetNotice;
  return {
    decisions: next,
    activeKey: active?.key,
    selectedAnswers: drifted ? [] : state.selectedAnswers,
    activeLeft: moved || (state.activeLeft && state.activeKey === active?.key),
    selectionResetNotice,
    destructiveConfirm: drifted ? null : state.destructiveConfirm,
    answeredHidden,
    readCount,
  };
}

export function moveTuiDecisionQueue(state: TuiDecisionQueueState, offset: -1 | 1): TuiDecisionQueueState {
  if (!state.decisions.length) return state;
  const index = state.decisions.findIndex(decision => decision.key === state.activeKey);
  const nextIndex = Math.max(0, Math.min(state.decisions.length - 1, (index < 0 ? 0 : index) + offset));
  if (nextIndex === index) {
    return { ...state, activeLeft: false, selectionResetNotice: null };
  }
  return {
    ...state,
    activeKey: state.decisions[nextIndex]!.key,
    selectedAnswers: [],
    activeLeft: false,
    selectionResetNotice: null,
    destructiveConfirm: null,
  };
}

export function markTuiDecisionAnswered(state: TuiDecisionQueueState, key: string): TuiDecisionQueueState {
  const answeredHidden = { ...state.answeredHidden, [key]: state.readCount + 1 };
  const index = state.decisions.findIndex(decision => decision.key === key);
  if (index < 0) return { ...state, answeredHidden };
  const decisions = state.decisions.filter(decision => decision.key !== key);
  if (key !== state.activeKey) {
    return { ...state, decisions, answeredHidden };
  }
  return {
    ...state,
    decisions,
    activeKey: decisions[Math.min(index, Math.max(0, decisions.length - 1))]?.key,
    selectedAnswers: [],
    activeLeft: false,
    selectionResetNotice: null,
    destructiveConfirm: null,
    answeredHidden,
  };
}

export function selectTuiDecisionAnswers(
  state: TuiDecisionQueueState,
  answers: readonly string[],
): TuiDecisionQueueState {
  return {
    ...state,
    selectedAnswers: [...answers],
    activeLeft: false,
    selectionResetNotice: null,
  };
}

export function selectableOptions(decision: QueueDecision | undefined): QueueSelectableOption[] {
  if (!decision) return [];
  if (decision.kind === "session") {
    return decision.prompt.options.map(option => ({
      value: String(option.index),
      label: option.label,
      sessionIndex: option.index,
      role: option.role,
    }));
  }
  const { options, recommendation, answerMode } = decision.decision;
  return decisionChoices(options, recommendation?.answers, answerMode).map(value => ({ value, label: value }));
}

export function recommendationAnswers(decision: QueueDecision | undefined): string[] {
  return decision && decision.kind !== "session"
    ? [...new Set(decision.decision.recommendation?.answers ?? [])]
    : [];
}

export function buildDecisionSubmitRequest(
  decision: QueueDecision,
  answers: readonly string[],
  confirmedDestructive: boolean,
): DecisionSubmitRequest {
  const path = stripApiPrefix(decision.answerPath);
  const targetKey = decisionTargetKey(decision.key);
  if (decision.kind === "session") {
    const optionIndex = Number(answers[0]);
    return {
      targetKey,
      decisionKey: decision.key,
      decisionKind: "session",
      kind: "session-answer",
      path,
      answerPath: decision.answerPath,
      promptId: decision.prompt.id,
      answers: [String(optionIndex)],
      confirmedDestructive,
      payload: { promptId: decision.prompt.id, ...seenRevision(decision.prompt), option: optionIndex },
    };
  }
  const text = formatDecisionAnswer(answers, decision.decision.answerMode);
  return {
    targetKey,
    decisionKey: decision.key,
    decisionKind: decision.kind,
    kind: "decision-answer",
    path,
    answerPath: decision.answerPath,
    revision: decision.revision,
    decisionId: decision.decision.id,
    answers: [...answers],
    confirmedDestructive: false,
    payload: { revision: decision.revision, text },
  };
}

function findDestructiveAcceptOption(decision: QueueDecision): QueueSelectableOption | undefined {
  if (decision.kind !== "session") return undefined;
  const options = selectableOptions(decision);
  return options.find(option => option.role === "accept")
    ?? options.find(option => option.role === "accept-always");
}

function handleDestructiveConfirmKey(
  state: TuiDecisionQueueState,
  input: DecisionKeyInput,
  active: QueueDecision | undefined,
  eligibility: DecisionEligibility,
): DecisionKeyResult {
  const confirm = state.destructiveConfirm!;
  if (
    !active
    || active.kind !== "session"
    || active.key !== confirm.decisionKey
    || active.prompt.id !== confirm.promptId
    || !active.prompt.destructive
  ) {
    return {
      state: { ...state, destructiveConfirm: null, selectedAnswers: [], selectionResetNotice: DECISION_DRIFT_NOTICE },
      handled: true,
      blockedReason: DECISION_DRIFT_NOTICE,
    };
  }
  if (input.key === "Escape") {
    return { state: { ...state, destructiveConfirm: null }, handled: true };
  }
  if (input.key === "Backspace") {
    return {
      state: { ...state, destructiveConfirm: { ...confirm, typed: confirm.typed.slice(0, -1) } },
      handled: true,
    };
  }
  if (input.key === "Enter") {
    if (!eligibility.canAnswer) {
      return { state, handled: true, blockedReason: eligibility.reason };
    }
    if (confirm.typed.trim() !== DESTRUCTIVE_CONFIRM_PHRASE) {
      return {
        state,
        handled: true,
        blockedReason: `Type "${DESTRUCTIVE_CONFIRM_PHRASE}" and press Enter to confirm this destructive action.`,
      };
    }
    const matchingOption = active.prompt.options.find(option => option.index === confirm.optionIndex);
    if (!matchingOption) {
      return {
        state: { ...state, destructiveConfirm: null, selectionResetNotice: DECISION_DRIFT_NOTICE },
        handled: true,
        blockedReason: DECISION_DRIFT_NOTICE,
      };
    }
    return {
      state: { ...state, destructiveConfirm: null, selectedAnswers: [] },
      handled: true,
      submit: buildDecisionSubmitRequest(active, [String(confirm.optionIndex)], true),
    };
  }
  if (!input.altKey && !input.ctrlKey && !input.metaKey && input.key.length === 1 && input.key >= " ") {
    const nextTyped = (confirm.typed + input.key).slice(0, 32);
    return {
      state: { ...state, destructiveConfirm: { ...confirm, typed: nextTyped } },
      handled: true,
    };
  }
  return { state, handled: true };
}

export function applyTuiDecisionKey(
  state: TuiDecisionQueueState,
  input: DecisionKeyInput,
  context: DecisionEligibilityContext,
): DecisionKeyResult {
  const active = activeQueueDecision(state);
  const eligibility = evaluateDecisionEligibility(active, context);

  if (state.destructiveConfirm) {
    return handleDestructiveConfirmKey(state, input, active, eligibility);
  }
  if (input.altKey || input.ctrlKey || input.metaKey) {
    return { state, handled: false };
  }
  if (!input.shiftKey && (input.key === "j" || input.key === "ArrowDown" || input.key === "s")) {
    return { state: moveTuiDecisionQueue(state, 1), handled: true };
  }
  if (!input.shiftKey && (input.key === "k" || input.key === "ArrowUp")) {
    return { state: moveTuiDecisionQueue(state, -1), handled: true };
  }
  if (!input.shiftKey && input.key === "t" && active && active.kind === "session") {
    return {
      state,
      handled: true,
      ptyHandoff: { sessionId: active.origin.id, reason: eligibility.terminalOnly ? "terminal-only" : "attach" },
    };
  }
  const isShiftA = input.key === "A" || (input.key === "a" && Boolean(input.shiftKey));
  if (isShiftA && active && active.kind === "session" && eligibility.destructive) {
    if (!eligibility.canAnswer) {
      return { state, handled: true, blockedReason: eligibility.reason };
    }
    const acceptOption = findDestructiveAcceptOption(active);
    if (!acceptOption || acceptOption.sessionIndex === undefined) {
      return { state, handled: true, blockedReason: "No accept option is available for this destructive prompt." };
    }
    return {
      state: {
        ...state,
        selectedAnswers: [],
        selectionResetNotice: null,
        destructiveConfirm: {
          decisionKey: active.key,
          promptId: active.prompt.id,
          optionIndex: acceptOption.sessionIndex,
          optionLabel: acceptOption.label,
          pattern: active.prompt.destructive!.pattern,
          typed: "",
        },
      },
      handled: true,
    };
  }
  if (input.shiftKey) {
    return { state, handled: false };
  }

  const options = selectableOptions(active);
  if (/^[1-9]$/.test(input.key)) {
    if (!active || !eligibility.canAnswer) {
      return { state, handled: false, blockedReason: eligibility.reason };
    }
    const option = options[Number(input.key) - 1];
    if (!option) return { state, handled: false };
    if (eligibility.destructive && isAcceptOptionRole(option.role)) {
      return {
        state,
        handled: true,
        blockedReason: `Destructive command cannot be accepted with a digit key. Press Shift+A and type "${DESTRUCTIVE_CONFIRM_PHRASE}".`,
      };
    }
    const selectedAnswers = eligibility.multiple
      ? state.selectedAnswers.includes(option.value)
        ? state.selectedAnswers.filter(answer => answer !== option.value)
        : [...state.selectedAnswers, option.value]
      : [option.value];
    return { state: selectTuiDecisionAnswers(state, selectedAnswers), handled: true };
  }

  if (input.key === "r") {
    if (!active || !eligibility.canAnswer) {
      return { state, handled: false, blockedReason: eligibility.reason };
    }
    const recommended = recommendationAnswers(active).filter(answer => options.some(option => option.value === answer));
    if (!recommended.length) return { state, handled: false };
    return {
      state: selectTuiDecisionAnswers(state, eligibility.multiple ? recommended : recommended.slice(0, 1)),
      handled: true,
    };
  }

  if (input.key === "Enter") {
    if (!active || !state.activeKey || !state.selectedAnswers.length) {
      return { state, handled: false };
    }
    if (!eligibility.canAnswer) {
      return { state, handled: false, blockedReason: eligibility.reason };
    }
    if (eligibility.destructive) {
      const selectedHasAccept = state.selectedAnswers.some(answer => {
        const match = options.find(option => option.value === answer);
        return isAcceptOptionRole(match?.role);
      });
      if (selectedHasAccept) {
        return {
          state: { ...state, selectedAnswers: [] },
          handled: true,
          blockedReason: `Destructive command requires Shift+A and typing "${DESTRUCTIVE_CONFIRM_PHRASE}".`,
        };
      }
    }
    return {
      state,
      handled: true,
      submit: buildDecisionSubmitRequest(active, state.selectedAnswers, false),
    };
  }

  return { state, handled: false };
}
