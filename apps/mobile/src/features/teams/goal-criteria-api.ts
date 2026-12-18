import * as Crypto from "expo-crypto";
import { commandDigest, commandKey, type Correction, type CriteriaCommand, type GoalRecordView } from "@infinite/attention";
import { api, type Connection, type GoalVerdictView } from "../../api/client";

export const loadGoalRecord = (connection: Connection, goalId: string) => api<GoalRecordView>(connection, `/goals/${goalId}/record`);
export const sendGoalCorrection = (connection: Connection, goalId: string, correction: Correction) =>
  api<GoalRecordView>(connection, `/goals/${goalId}/record`, { body: correction });
export const loadGoalVerdicts = (connection: Connection, goalId: string) =>
  api<{ verdicts: GoalVerdictView[] }>(connection, `/goals/${goalId}/verdicts`).then(value => value.verdicts);

const sha256Hex = (text: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text);
export async function checkDigests(checks: readonly CriteriaCommand[]): Promise<Map<string, string>> {
  return new Map(await Promise.all(checks.map(async run => [commandKey(run), await commandDigest(run, sha256Hex)] as const)));
}
