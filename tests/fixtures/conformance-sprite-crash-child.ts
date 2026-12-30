import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryTraceSink } from "../../packages/host/src/conformance/trace.js";
import { appendRunEvent } from "../../packages/host/src/run-events.js";
import { SpriteLaunchStore } from "../../packages/host/src/sprites/launch-store.js";
import { SpriteLedger } from "../../packages/host/src/sprites/ledger.js";
import type { SpritesService } from "../../packages/host/src/sprites/service.js";
import type { SpriteSummary } from "../../packages/host/src/sprites/types.js";
import { SpriteWorkerRecovery, type RecoveryHost } from "../../packages/host/src/sprites/worker-resume.js";
import { SpriteWorkerStarts } from "../../packages/host/src/sprites/worker-resume-state.js";
import type { Stored } from "../../packages/host/src/teams.js";
import type { Config, Session } from "../../packages/host/src/types.js";
import { unseal, writeSealed } from "../../packages/host/src/vault.js";

type CrashCut = "after-lock" | "after-reserve" | "after-spawn" | "after-starting";

type ChildArgs = {
  root: string;
  runId: string;
  memberId: string;
  sessionId: string;
  name: string;
  keyHex: string;
  cut: CrashCut;
  workerPid: number;
  outputPath: string;
};

const rawArgs = readFileSync(process.argv[2]!, "utf8");
const args = JSON.parse(rawArgs) as ChildArgs;
const key = Buffer.from(args.keyHex, "hex");
const stateDir = join(args.root, "state");
const runDir = join(args.root, "run");
const workspaceDir = join(args.root, "workspaces");
const sessionDir = join(stateDir, "sessions", args.sessionId);
const teamFile = join(stateDir, "teams", `${args.runId}.sealed`);
const stored = unseal<Stored>(key, `team:${args.runId}`, readFileSync(teamFile, "utf8"));
const meta = unseal<{ session: Session; fingerprint: string }>(
  key,
  `${args.sessionId}:meta`,
  readFileSync(join(sessionDir, "meta.sealed"), "utf8"),
);
const ownerLabel = "infinite-owner:test-host";
const ledger = new SpriteLedger(stateDir, key, "inf-");
const opStore = new SpriteLaunchStore(stateDir, key);
const sink = new MemoryTraceSink();

const config: Config = {
  stateDir,
  runDir,
  keyFile: join(args.root, "key"),
  maxSessions: 4,
  port: 0,
  origin: "http://127.0.0.1",
  tokens: [],
  environment: "cloud",
  enableDemo: false,
  agents: { claude: { command: "claude", args: [] } },
  projects: [{ id: stored.run.projectId, name: stored.run.title, path: stored.run.workspace }],
  teams: { workspaceDir },
};

const host: RecoveryHost = {
  manager: {
    config,
    key,
    socketTarget: { runDir },
    meta: () => meta,
  } as unknown as RecoveryHost["manager"],
  closed: false,
  records: new Map([[args.runId, stored]]),
  async enqueue(_id, work) { return work(); },
  event: (record, text) => appendRunEvent(record.run, text),
  save: record => writeSealed(teamFile, key, `team:${args.runId}`, record),
  sealedRun: () => unseal<Stored>(key, `team:${args.runId}`, readFileSync(teamFile, "utf8")).run,
};

const sprites = {
  config: { namePrefix: "inf-", apiUrl: "https://example.invalid", apiVersion: "2026-12-01" },
  api: {
    async getSprite(targetName: string): Promise<SpriteSummary | undefined> {
      if (targetName !== args.name) return undefined;
      return { name: args.name, status: "running", labels: [ownerLabel] };
    },
    async workerToken(): Promise<string> {
      return "scoped-token";
    },
  },
  ledger,
  ownerLabel,
  tracer: sink,
  launches: { recovered: true, active: new Set<string>() },
  operations: { store: opStore },
  async confirmMemberMissing() {},
  async workerBootstrap(placementArg: { name: string; dir: string }) {
    return {
      name: placementArg.name,
      dir: placementArg.dir,
      token: "scoped-token",
      epoch: 1,
      apiUrl: "https://example.invalid",
      apiVersion: "2026-12-01",
    };
  },
};

function exitAtCut(extra: Record<string, unknown> = {}): never {
  writeFileSync(args.outputPath, JSON.stringify({ steps: sink.steps(), ...extra }));
  process.exit(0);
}

if (args.cut === "after-reserve") {
  const origRecord = sink.record.bind(sink);
  sink.record = (machine, entity, kind, payload) => {
    if (kind === "sprite.spawn") exitAtCut();
    origRecord(machine, entity, kind, payload);
  };
}

const starts = new SpriteWorkerStarts(sessionDir, key, args.sessionId, sink);
const recovery = new SpriteWorkerRecovery(
  host,
  sprites as unknown as SpritesService,
  async input => {
    if (args.cut === "after-spawn") {
      exitAtCut({ capturedInput: { sprite: input.sprite, profile: input.profile, hooks: input.hooks } });
    }
    if (args.cut === "after-starting") {
      await starts.starting(args.workerPid, {
        sprite: input.sprite,
        profile: input.profile,
        attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
      });
      exitAtCut();
    }
  },
  async () => {
    if (args.cut === "after-lock") exitAtCut();
    return true;
  },
  sink,
);

await recovery.detect(args.sessionId);
throw new Error(`crash child did not hit cut ${args.cut}`);
