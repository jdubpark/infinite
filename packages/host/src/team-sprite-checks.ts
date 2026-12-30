import { randomUUID } from "node:crypto";
import { SpriteCheckUnavailable, type SpriteCheckReceipt, type SpriteCheckSession } from "./sprites/check-run.js";
import { redactCheckCommand } from "./sprites/guest-input.js";
import type { SpritesService } from "./sprites/service.js";
import { checkCurrent, DEFAULT_CHECK_MINUTES, runCheckCommands, type CheckBatch, type CheckIdentity, type VerificationCommand } from "./team-check-batch.js";
import type { ConsumerHost } from "./team-consumer.js";
import { timestamp } from "./team-kernel.js";
import type { TeamCommand, TeamRun } from "./team-types.js";
import { assertMemberReadOnly, TeamError } from "./team-workspace.js";
import type { Stored } from "./teams.js";

type TeamCheckEntry = TeamRun["checks"][number];

export function spriteImageSetup(sprites: SpritesService, run: TeamRun, configured: { setup?: TeamCommand } | undefined): TeamCommand | undefined {
  const overrides = sprites.config.members?.setup;
  if (overrides && Object.hasOwn(overrides, run.projectId)) return overrides[run.projectId];
  return configured?.setup;
}

function upsertReceipt(run: TeamRun, receipt: SpriteCheckReceipt, { revision, round }: CheckIdentity) {
  const receipts = run.checkReceipts ??= [];
  const index = receipts.findIndex(item => item.id === receipt.id);
  if (index >= 0) receipts[index] = { ...receipt, revision, round };
  else receipts.push({ ...receipt, revision, round });
}

export async function runSpriteChecks(input: {
  host: ConsumerHost;
  stored: Stored;
  identity: CheckIdentity;
  sprites: SpritesService;
  commands: VerificationCommand[];
  imageSetup: TeamCommand | undefined;
  signal: AbortSignal;
}): Promise<CheckBatch> {
  const { host, stored, identity, sprites, commands, imageSetup, signal } = input;
  const run = stored.run, { revision, round, head } = identity;
  const prefix = host.config.teams?.commandPrefix;
  host.assertRunPath(stored, run.workspace);
  await assertMemberReadOnly(run.workspace, head, prefix, signal, "integration");
  let session: SpriteCheckSession;
  try {
    session = await sprites.checks.open({
      checkId: randomUUID(), runId: run.id, projectId: run.projectId, cwd: run.workspace, commit: head,
      commands: commands.map(entry => entry.command), imageSetup, prefix: host.prefixFor(run),
      assertPath: cwd => host.assertRunPath(stored, cwd), signal,
      timeoutMs: (host.config.teams?.checkMinutes ?? DEFAULT_CHECK_MINUTES) * 60_000,
    });
  } catch (error) {
    if (!(error instanceof SpriteCheckUnavailable)) throw error;
    const first = commands[0]!;
    const at = timestamp();
    const unavailable: TeamCheckEntry = {
      command: redactCheckCommand(first.command), ...first.phase && { phase: first.phase }, startedAt: at, revision, round, headCommit: head,
      status: "interrupted", finishedAt: at, exitCode: null, output: "The check did not start: " + error.message, receiptId: error.receipt.id,
    };
    const appended = await host.enqueue(run.id, () => {
      if (host.closed) return false;
      upsertReceipt(run, error.receipt, identity);
      const current = checkCurrent(host, stored, identity, signal);
      if (current) run.checks.push(unavailable);
      host.save(stored);
      return current;
    });
    return appended ? { results: [unavailable], spriteFailed: true } : { results: [] };
  }
  const record = () => upsertReceipt(run, session.receipt, identity);
  try {
    const { id, golden } = session.receipt;
    await host.enqueue(run.id, () => {
      if (!checkCurrent(host, stored, identity, signal)) return;
      host.event(stored, `Configured checks are running in a fresh Sprite forked from the golden image at checkpoint ${golden?.checkpoint ?? "unknown"}.`);
      record();
      host.save(stored);
    });
    const results = await runCheckCommands(host, stored, identity, signal, commands, {
      receiptId: id,
      record,
      async run(entry, timeoutMs, onOutput) {
        const result = await session.run(entry, timeoutMs, onOutput);
        const { changed } = result;
        return changed ? { ...result, settle: () => { throw new TeamError(409, changed.code, changed.reason); } } : result;
      },
    });
    if (!host.closed && !signal.aborted) await assertMemberReadOnly(run.workspace, head, prefix, signal, "integration");
    return session.receipt.outcome === "lost" ? { results, spriteFailed: true } : { results };
  } finally {
    const receipt = await session.close();
    if (!host.closed) {
      await host.enqueue(run.id, () => {
        if (host.closed) return;
        upsertReceipt(run, receipt, identity);
        host.save(stored);
      });
    }
  }
}
