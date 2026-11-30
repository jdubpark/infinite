export class IllegalStateTransitionError extends Error {
  readonly machine: string;
  readonly from: string;
  readonly to: string;
  constructor(machine: string, from: string, to: string) {
    super(`${machine} may not transition from ${from} to ${to}`);
    this.name = "IllegalStateTransitionError";
    this.machine = machine;
    this.from = from;
    this.to = to;
  }
}

export interface StateMachine<S extends string> {
  readonly name: string;
  readonly states: readonly S[];
  may(from: S, to: S): boolean;
  transition(from: S, to: S): S;
  isTerminal(state: S): boolean;
  sources(to: S): readonly S[];
}

export function defineStateMachine<S extends string>(spec: {
  name: string;
  transitions: Readonly<Record<S, readonly S[]>>;
}): StateMachine<S> {
  const states = Object.freeze(Object.keys(spec.transitions) as S[]);
  const declared = new Set<S>(states);
  const edges = new Map<S, ReadonlySet<S>>();
  const reverse = new Map<S, S[]>();
  for (const state of states) reverse.set(state, []);
  for (const from of states) {
    const uniqueTargets = new Set(spec.transitions[from]);
    for (const to of uniqueTargets) {
      if (!declared.has(to)) {
        throw new Error(`${spec.name} declares unknown target state "${to}" from "${from}"`);
      }
      reverse.get(to)!.push(from);
    }
    edges.set(from, uniqueTargets);
  }
  const frozenSources = new Map<S, readonly S[]>();
  for (const state of states) frozenSources.set(state, Object.freeze(reverse.get(state)!));
  const empty = Object.freeze([] as S[]);
  const may = (from: S, to: S) => edges.get(from)?.has(to) ?? false;
  return {
    name: spec.name,
    states,
    may,
    transition(from: S, to: S) {
      if (!may(from, to)) throw new IllegalStateTransitionError(spec.name, from, to);
      return to;
    },
    isTerminal: (state: S) => (edges.get(state)?.size ?? 0) === 0,
    sources: (to: S) => frozenSources.get(to) ?? empty,
  };
}

export type WorkerLifecycleStatus = "starting" | "running" | "exited" | "recording-error";

export const workerLifecycle = defineStateMachine<WorkerLifecycleStatus>({
  name: "WorkerLifecycle",
  transitions: {
    starting: ["running", "exited", "recording-error"],
    running: ["running", "exited", "recording-error"],
    exited: ["recording-error"],
    "recording-error": [],
  },
});

export type HandoffLifecycleStatus =
  | "requested"
  | "waiting-for-control"
  | "stopping"
  | "creating"
  | "started"
  | "blocked";

export const handoffLifecycle = defineStateMachine<HandoffLifecycleStatus>({
  name: "HandoffLifecycle",
  transitions: {
    requested: ["waiting-for-control", "stopping", "started", "blocked"],
    "waiting-for-control": ["waiting-for-control", "stopping", "started", "blocked"],
    stopping: ["waiting-for-control", "stopping", "creating", "started", "blocked"],
    creating: ["waiting-for-control", "stopping", "creating", "started", "blocked"],
    started: [],
    blocked: [],
  },
});
