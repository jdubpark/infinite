import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  evaluateWitnessCheckpoint,
  type AuditHoldReason,
  type AuditProofPage,
  type AuditStatusResponse,
  type MeAudit,
  type RestoreCurrentSummary,
  type SignedCheckpoint,
  type WitnessAlarm,
  type WitnessRecord,
  type WitnessRequest,
} from "@infinite/remote";
import type { ClientApi, ClientConfig } from "./client-api.js";

const MAX_CLI_PROOF_ROWS = 200_000;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

type WitnessStoreFile = {
  version: 1;
  records: Record<string, WitnessRecord>;
};

export function cliWitnessPath(configPath: string): string {
  return join(dirname(configPath), "witness.json");
}

export function cliConnectionKey(config: ClientConfig): string {
  return `${config.origin}/${config.relay?.machineId ?? "direct"}`;
}

export function loadCliWitnessStore(path: string): WitnessStoreFile {
  if (!existsSync(path)) return { version: 1, records: {} };
  let parsed: Partial<WitnessStoreFile>;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<WitnessStoreFile>;
  } catch (error) {
    throw new Error(`Witness store at ${path} is unreadable (${error instanceof Error ? error.message : String(error)}).`);
  }
  if (!parsed || parsed.version !== 1 || !parsed.records || typeof parsed.records !== "object" || Array.isArray(parsed.records)) {
    throw new Error(`Witness store at ${path} is corrupt.`);
  }
  return { version: 1, records: { ...parsed.records } };
}

export function saveCliWitnessStore(path: string, store: WitnessStoreFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function withWitnessLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try { writeSync(fd, payload); } finally { closeSync(fd); }
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const info = statSync(lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          let holderAlive = false;
          try {
            const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
            if (typeof parsed.pid === "number") holderAlive = processAlive(parsed.pid);
          } catch {
          }
          if (!holderAlive) {
            const stalePath = `${lockPath}.stale.${token}`;
            try {
              renameSync(lockPath, stalePath);
              try {
                const moved = JSON.parse(readFileSync(stalePath, "utf8")) as { pid?: number };
                if (typeof moved.pid === "number" && processAlive(moved.pid)) {
                  try { renameSync(stalePath, lockPath); } catch {}
                } else {
                  try { unlinkSync(stalePath); } catch {}
                }
              } catch {
                try { unlinkSync(stalePath); } catch {}
              }
            } catch {
            }
            continue;
          }
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for witness lock ${lockPath}.`);
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  const heartbeat = setInterval(() => {
    const now = new Date();
    try { utimesSync(lockPath, now, now); } catch {}
  }, 10_000);
  heartbeat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try {
      const current = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: string };
      if (current.token === token) unlinkSync(lockPath);
    } catch {
    }
  }
}

export function formatWitnessAlarmLine(record: WitnessRecord): string | undefined {
  if (!record.alarm) return undefined;
  return `[Infinite] AUDIT ALARM (${record.alarm.code}): host ${record.connection} reported seq=${record.alarm.observed.checkpoint.seq} epoch=${record.alarm.observed.checkpoint.restoreEpoch}, while this client verified seq=${record.signed.checkpoint.seq} epoch=${record.restoreEpoch}.`;
}

export type CliWitnessVerifyResult = {
  record?: WitnessRecord;
  alarm?: WitnessAlarm;
  storageError?: string;
  verificationFailed?: boolean;
};

export async function verifyCliWitness(options: {
  configPath: string;
  config: ClientConfig;
  api: ClientApi;
  role: "owner" | "controller" | "viewer";
  audit: MeAudit | undefined;
  stderr?: (line: string) => void;
}): Promise<CliWitnessVerifyResult> {
  const { configPath, config, api, role, audit } = options;
  const writeErr = options.stderr ?? (line => console.error(line));
  const witnessFile = cliWitnessPath(configPath);
  const key = cliConnectionKey(config);
  const expectedPublicKey = "auth" in config ? config.auth?.checkpointPublicKey : undefined;
  if (!audit?.signed && expectedPublicKey === undefined && !existsSync(witnessFile)) {
    return {};
  }

  let lastStored: WitnessRecord | undefined;
  try {
    return await withWitnessLock(witnessFile, async () => {
      let store: WitnessStoreFile;
      try {
        store = loadCliWitnessStore(witnessFile);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeErr(`[Infinite] AUDIT ALARM (witness-storage-unreadable): ${message}`);
        return { storageError: message };
      }
      const stored = store.records[key];
      lastStored = stored;
      if (!audit?.signed) {
        if (stored?.alarm) {
          const line = formatWitnessAlarmLine(stored);
          if (line) writeErr(line);
        }
        if (stored || expectedPublicKey !== undefined) {
          writeErr(`[Infinite] AUDIT WARNING (checkpoint-missing): host ${key} did not provide a signed audit checkpoint.`);
          return {
            ...(stored ? { record: stored } : {}),
            ...(stored?.alarm ? { alarm: stored.alarm } : {}),
            verificationFailed: true,
          };
        }
        return {};
      }

      const result = await evaluateWitnessCheckpoint({
        connection: key,
        stored,
        incoming: audit.signed,
        role,
        holdReasons: audit.holdReasons,
        ...(expectedPublicKey !== undefined ? { expectedPublicKey } : {}),
        maxProofRowsPerRefresh: MAX_CLI_PROOF_ROWS,
        persistRecord: record => {
          store.records[key] = record;
          saveCliWitnessStore(witnessFile, store);
          lastStored = record;
        },
        transport: {
          fetchProof: (afterSeq, limit) => api.json<AuditProofPage>(`/audit/proof?after=${afterSeq}&limit=${limit}`),
          fetchRestoreCurrent: async () => {
            const res = await api.json<{ restore: RestoreCurrentSummary | null }>("/audit/restore/current");
            return res.restore ?? undefined;
          },
          postWitness: async (request: WitnessRequest) => {
            await api.json("/audit/witness", request);
          },
          requestId: () => randomUUID(),
        },
      });

      const alarm = result.alarm ?? result.record?.alarm;
      if (alarm) {
        const line = result.record
          ? formatWitnessAlarmLine(result.record)
          : `[Infinite] AUDIT ALARM (${alarm.code}): checkpoint verification failed for ${key}.`;
        if (line) writeErr(line);
      }
      if (result.restorePrompt) {
        writeErr(
          `[Infinite] Host restore declared (${result.restorePrompt.summary.restoreId}): ${result.restorePrompt.summary.reason} `
          + `(lostRows=${result.restorePrompt.lostRows}). Acknowledge with: infinite audit restore ack --restore-id ${result.restorePrompt.summary.restoreId} --confirm restored-from-backup`,
        );
      } else if (!alarm && result.restoreNotice) {
        writeErr(
          `[Infinite] Host restore acknowledged (epoch ${result.restoreNotice.summary.restoreEpoch}, lostRows=${result.restoreNotice.lostRows}).`,
        );
      }
      const finalRecord = result.record ?? stored;
      return { ...(finalRecord ? { record: finalRecord } : {}), ...(alarm ? { alarm } : {}) };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeErr(`[Infinite] AUDIT WARNING (verification-failed): host ${key} audit checkpoint verification failed (${message}).`);
    return {
      ...(lastStored ? { record: lastStored } : {}),
      ...(lastStored?.alarm ? { alarm: lastStored.alarm } : {}),
      verificationFailed: true,
    };
  }
}

type Options = Record<string, string | boolean>;

export async function handleAuditClientCommand(
  positional: string[],
  options: Options,
  api: ClientApi,
  configPath: string,
  config: ClientConfig,
): Promise<boolean> {
  const [sub, action] = positional;
  const json = options["--json"] === true;

  if (!sub || sub === "status") {
    const me = await api.json<{ role: "owner" | "controller" | "viewer"; audit?: MeAudit }>("/me");
    const witnessResult = await verifyCliWitness({ configPath, config, api, role: me.role, audit: me.audit });
    let status: AuditStatusResponse | undefined;
    if (me.role === "owner") {
      status = await api.json<AuditStatusResponse>("/audit/status");
    }
    const payload = {
      meAudit: me.audit ?? null,
      status: status ?? null,
      witness: witnessResult.record ?? null,
      ...(witnessResult.alarm ? { alarm: witnessResult.alarm } : {}),
      ...(witnessResult.storageError ? { storageError: witnessResult.storageError } : {}),
      ...(witnessResult.verificationFailed ? { verificationFailed: true } : {}),
    };
    if (json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Audit state: ${status?.state ?? me.audit?.status ?? "unknown"}`);
      if (status?.head) {
        console.log(`Chain head: instance=${status.head.instanceId} epoch=${status.head.restoreEpoch} seq=${status.head.seq}`);
      }
      if (status?.gate.state === "held") {
        console.log(`Holds: ${status.gate.reasons.join(", ")}`);
      }
      if (status) {
        console.log(`Unwitnessed: ${status.unwitnessed.rows} rows (${status.unwitnessed.seconds}s / max ${status.unwitnessed.maxSeconds}s)`);
        console.log(`Anchor: ${status.anchor.status}`);
      }
      if (witnessResult.alarm) {
        console.log(`Witness alarm: ${witnessResult.alarm.code}`);
      } else if (witnessResult.storageError) {
        console.log(`Witness alarm: witness-storage-unreadable (${witnessResult.storageError})`);
      } else if (witnessResult.verificationFailed) {
        console.log("Witness warning: host audit verification failed");
      }
    }
    if (witnessResult.alarm || witnessResult.storageError || witnessResult.verificationFailed) process.exitCode = 3;
    return true;
  }

  if (sub === "checkpoint") {
    const signed = await api.json<SignedCheckpoint>("/audit/checkpoint");
    console.log(JSON.stringify(signed, null, 2));
    return true;
  }

  if (sub === "restore" && action === "declare") {
    const reason = typeof options["--reason"] === "string" ? options["--reason"].trim() : "";
    if (!reason) throw new Error("Usage: infinite audit restore declare --reason \"<text>\"");
    const store = loadCliWitnessStore(cliWitnessPath(configPath));
    const stored = store.records[cliConnectionKey(config)];
    const response = await api.json<{ restore: RestoreCurrentSummary; checkpoint: SignedCheckpoint }>(
      "/audit/restore/declare",
      {
        requestId: String(options["--request-id"] ?? randomUUID()),
        reason,
        ...(stored ? { seen: stored.signed } : {}),
      },
    );
    if (json) console.log(JSON.stringify(response, null, 2));
    else console.log(`Restore declared and acknowledged: ${response.restore.restoreId} (epoch ${response.restore.restoreEpoch})`);
    return true;
  }

  if (sub === "restore" && action === "ack") {
    const restoreId = typeof options["--restore-id"] === "string" ? options["--restore-id"] : undefined;
    const confirm = options["--confirm"];
    if (confirm !== "restored-from-backup") {
      throw new Error("Usage: infinite audit restore ack [--restore-id UUID] --confirm restored-from-backup");
    }
    let resolvedId = restoreId;
    if (!resolvedId) {
      const current = await api.json<{ restore: RestoreCurrentSummary | null }>("/audit/restore/current");
      if (!current.restore) throw new Error("No declared restore is pending on this host.");
      resolvedId = current.restore.restoreId;
    }
    const store = loadCliWitnessStore(cliWitnessPath(configPath));
    const stored = store.records[cliConnectionKey(config)];
    const response = await api.json<{ restore: RestoreCurrentSummary; checkpoint: SignedCheckpoint }>(
      "/audit/restore/ack",
      {
        requestId: String(options["--request-id"] ?? randomUUID()),
        restoreId: resolvedId,
        confirm: "restored-from-backup",
        ...(stored ? { seen: stored.signed } : {}),
      },
    );
    if (json) console.log(JSON.stringify(response, null, 2));
    else console.log(`Restore acknowledged: ${response.restore.restoreId} (epoch ${response.restore.restoreEpoch})`);
    return true;
  }

  if (sub === "resolve") {
    const raw = typeof options["--reasons"] === "string" ? options["--reasons"] : "";
    const reasons = raw.split(",").map(s => s.trim()).filter(Boolean) as AuditHoldReason[];
    if (reasons.length === 0) throw new Error("Usage: infinite audit resolve --reasons r1,r2 [--note \"<text>\"]");
    const note = typeof options["--note"] === "string" ? options["--note"].trim() : undefined;
    const response = await api.json("/audit/holds/resolve", {
      requestId: String(options["--request-id"] ?? randomUUID()),
      reasons,
      ...(note ? { note } : {}),
    });
    console.log(JSON.stringify(response, null, 2));
    return true;
  }

  throw new Error("Usage: infinite audit status | checkpoint | restore declare|ack | resolve [--json]");
}
