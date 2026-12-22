import { DatabaseSync } from "node:sqlite";
import type { WriterMutant } from "./feed-writer-sim-script.js";

type Fence = (write: object, reservedTurns?: number) => string | undefined;
type Offer = { draft: { kind: string; report?: string } };

function mutateDatabase(path: string, write: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(path);
  try {
    write(db);
  } finally {
    db.close();
  }
}

function withdrawal(ignoredAt: "dispatch" | "return"): WriterMutant["mutate"] {
  return ({ engine }) => {
    const active: (offer: object) => boolean = Reflect.get(engine, "entryActive").bind(engine);
    const dispatched = new WeakSet<object>();
    Reflect.set(engine, "entryActive", (offer: object) => {
      const stage = dispatched.has(offer) ? "return" : "dispatch";
      dispatched.add(offer);
      return stage === ignoredAt || active(offer);
    });
  };
}

export const WRITER_MUTANTS: WriterMutant[] = [
  {
    invariant: "one-post-per-source-key", name: "the store loses its source key index", detail: /source key \S+ has \d+ posts/,
    mutate: ({ databasePath }) => mutateDatabase(databasePath, db => db.exec(`
      CREATE TRIGGER IF NOT EXISTS lose_source_key AFTER INSERT ON feed_posts
      BEGIN UPDATE feed_posts SET source_key_hash = NULL WHERE post_id = NEW.post_id; END;
    `)),
  },
  {
    invariant: "one-post-per-source-key", name: "the engine forgets a pending write", detail: /two writes are in flight for/,
    mutate({ engine }) {
      const writes: Map<string, unknown> = Reflect.get(engine, "writes");
      writes.has = () => false;
    },
  },
  {
    invariant: "no-model-call-while-fenced", name: "the writer ignores a host halt", detail: /the writer was called while-halted/,
    bypass: "halt",
  },
  {
    invariant: "no-model-call-while-fenced", name: "the writer ignores an open host fuse", detail: /the writer was called while-fuse-held/,
    bypass: "fuse",
  },
  {
    invariant: "no-model-call-while-fenced", name: "the writer ignores the hourly turn limit", detail: /the writer was called at-limit/,
    bypass: "limit",
  },
  {
    invariant: "no-model-call-while-fenced", name: "the writer ignores a disabled feed", detail: /the writer was called while-disabled/,
    bypass: "disabled",
  },
  {
    invariant: "no-model-call-while-fenced", name: "the writer checks the spend fuse of the first project only",
    detail: /the writer was called while-project-fuse-held/,
    mutate({ engine }) {
      const gate: (projectIds: readonly string[], reservedTurns?: number) => unknown = Reflect.get(engine, "gate").bind(engine);
      Reflect.set(engine, "gate", (projectIds: readonly string[], reservedTurns?: number) => gate(projectIds.slice(0, 1), reservedTurns));
    },
  },
  {
    invariant: "sensitive-text-stays-out", name: "a post carries the raw message it was built from", detail: /post \S+ carries sensitive text/,
    mutate({ store, withheld }) {
      const write = store.createPost.bind(store);
      store.createPost = input => write({ ...input, body: withheld(input.sourceKey) ?? input.body });
    },
  },
  {
    invariant: "current-draft-settles-once", name: "the projector moves past an entry whose write is pending",
    detail: /has no post and no pending write/, advanceCursor: true,
  },
  {
    invariant: "retention-change-drops-the-answer", name: "a pending write ignores a retention change",
    detail: /kept an answer that arrived after a retention change/,
    mutate: ({ store }) => { Object.defineProperty(store, "retentionRevision", { get: () => 0 }); },
  },
  {
    invariant: "deleted-evidence-gets-no-post", name: "a pending write ignores a removed record",
    detail: /a write posted for team t3 after its record was removed/,
    mutate: ({ engine }) => { Reflect.set(engine, "sourcePresent", () => true); },
  },
  {
    invariant: "paused-author-stays-silent", name: "a pending write ignores a Feed pause", detail: /paused author \S+ posted/,
    mutate({ store }) {
      const read = store.getProfile.bind(store);
      store.getProfile = id => ({ ...read(id), paused: false });
    },
  },
  {
    invariant: "paused-author-gets-no-model-call", name: "the writer reads a pause from the author's profile only",
    detail: /the writer was called for paused team t2/,
    mutate: ({ engine }) => { Reflect.set(engine, "targetPaused", () => false); },
  },
  {
    invariant: "withdrawn-entry-gets-no-post", name: "a queued write ignores a withdrawal", detail: /the writer received withdrawn entry/,
    mutate: withdrawal("dispatch"),
  },
  {
    invariant: "withdrawn-entry-gets-no-post", name: "a write in flight ignores a withdrawal", detail: /withdrawn entry .+ has a post/,
    mutate: withdrawal("return"),
  },
  {
    invariant: "rolled-back-projection-queues-nothing", name: "an offer goes to the write queue inside the projection",
    detail: /a write started from a projection that rolled back while both slots were busy/,
    mutate({ engine }) {
      const release: (writes: [string, unknown][]) => void = Reflect.get(engine, "release").bind(engine);
      Reflect.set(engine, "queue", (sourceKey: string, write: unknown) => release([[sourceKey, write]]));
    },
  },
  {
    invariant: "post-holds-only-agent-sentences", name: "a post carries a sentence the model wrote",
    detail: /became ".+ The model added this\."/,
    mutate({ store }) {
      const write = store.createPost.bind(store);
      store.createPost = input => write(input.authority === "agent-claim" && input.sourceKey
        ? { ...input, body: `${input.body} The model added this.` } : input);
    },
  },
  {
    invariant: "closed-gate-drops-the-answer", name: "a write keeps an answer that arrived after the gate closed",
    detail: /kept an answer that arrived after the gate closed/,
    mutate({ engine }) {
      const fence: Fence = Reflect.get(engine, "fence").bind(engine);
      Reflect.set(engine, "fence", (write: object, reservedTurns = 0) => reservedTurns < 0 ? undefined : fence(write, reservedTurns));
    },
  },
  {
    invariant: "closed-gate-drops-the-answer", name: "a write keeps an answer when the fuse was already held after its own turn",
    detail: /kept an answer that arrived after its own turn opened the spend fuse/,
    mutate({ engine, store }) {
      const fence: Fence = Reflect.get(engine, "fence").bind(engine);
      const bill = store.recordModelTurn.bind(store);
      const charged = new WeakMap<object, string | undefined>();
      let dispatching: object | undefined;
      Reflect.set(engine, "fence", (write: object, reservedTurns = 0) => {
        if (reservedTurns >= 0) dispatching = write;
        const state = fence(write, reservedTurns);
        return reservedTurns < 0 && state === "fuse-held" && charged.get(write) === "fuse-held" ? undefined : state;
      });
      store.recordModelTurn = projectId => {
        bill(projectId);
        if (dispatching) charged.set(dispatching, fence(dispatching));
      };
    },
  },
  {
    invariant: "question-report-gets-no-model-call", name: "a question report goes to the selection model",
    detail: /the writer received question report/,
    mutate({ engine }) {
      const admit: (offer: Offer) => unknown = Reflect.get(engine, "admit").bind(engine);
      Reflect.set(engine, "admit", (offer: Offer) => admit({ ...offer, draft: { ...offer.draft, report: undefined } }));
    },
  },
];
