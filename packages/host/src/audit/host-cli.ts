import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readConfig } from "../config.js";
import { evidenceDatabasePath } from "../evidence/store.js";
import {
  emptyHaltRecord,
  HALT_EPOCHS_FILE,
  HALT_FILE,
  haltEpochsDigest,
  haltRecordDigest,
  readHaltEpochs,
  readHaltRecord,
} from "../halt/record.js";
import { repairAuditChain, writeRestoreMarker } from "./restore-marker.js";
import { signedCheckpointSchema, type HaltSide, type SignedCheckpoint } from "./types.js";

const ZERO_HEX = "0".repeat(64);

export async function handleHostAuditCommand(argv: string[]): Promise<boolean> {
  if (argv[0] !== "audit" || (argv[1] !== "declare-restore" && argv[1] !== "repair")) {
    return false;
  }
  const subcommand = argv[1];
  const { values } = parseArgs({
    args: argv.slice(2),
    allowPositionals: false,
    options: {
      config: { type: "string" },
      reason: { type: "string" },
      checkpoint: { type: "string" },
      confirm: { type: "boolean" },
    },
  });
  const configFile = resolve(
    values.config ?? process.env.INFINITE_CONFIG ?? join(homedir(), ".config/infinite/config.json"),
  );
  const { config, key } = readConfig(configFile);

  if (subcommand === "declare-restore") {
    const reason = values.reason?.trim();
    if (!reason || reason.length > 500) {
      throw new Error("Usage: infinite audit declare-restore --reason \"<text>\" [--checkpoint FILE] [--config FILE]");
    }
    let backupCheckpoint: SignedCheckpoint | undefined;
    if (values.checkpoint) {
      const parsed = signedCheckpointSchema.safeParse(JSON.parse(readFileSync(resolve(values.checkpoint), "utf8")));
      if (!parsed.success) throw new Error("The backup checkpoint file is invalid.");
      backupCheckpoint = parsed.data;
    }
    const restoreId = randomUUID();
    writeRestoreMarker(config.stateDir, key, {
      version: 1,
      restoreId,
      declaredAt: new Date().toISOString(),
      reason,
      ...(backupCheckpoint ? { backupCheckpoint } : {}),
    });
    console.log(`Declared restore ${restoreId}. Start the host and acknowledge from an owner device.`);
    return true;
  }

  if (!values.confirm) {
    throw new Error("Usage: infinite audit repair --confirm [--config FILE]");
  }
  const haltRead = readHaltRecord(join(config.stateDir, HALT_FILE), key);
  const epochsRead = readHaltEpochs(join(config.stateDir, HALT_EPOCHS_FILE), key);
  const record = haltRead.state === "readable" ? haltRead.record : emptyHaltRecord();
  const baseline: HaltSide = {
    haltRevision: record.revision,
    haltDigest: haltRecordDigest(record),
    haltEpochRevision: epochsRead.state === "readable" ? epochsRead.epochs.revision : 0,
    haltEpochDigest: epochsRead.state === "readable" ? haltEpochsDigest(epochsRead.epochs) : ZERO_HEX,
  };
  const result = repairAuditChain({
    databasePath: evidenceDatabasePath(config.stateDir),
    vaultKey: key,
    baseline,
    halts: record.halts,
    epochs: epochsRead.state === "readable" ? epochsRead.epochs : undefined,
  });
  console.log(
    `Repaired audit chain for ${result.instanceId}: archived ${result.archivedRows} rows to audit_chain_archive_${result.priorRestoreEpoch}, `
    + `advanced restoreEpoch to ${result.restoreEpoch}, genesis ${result.genesisHash}.`,
  );
  return true;
}
