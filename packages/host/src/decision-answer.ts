import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Response } from "express";
import { z } from "zod";
import type { AnswerResult } from "@infinite/attention";
import type { CmuxSessions } from "./cmux/index.js";
import { workerCall } from "./ipc.js";
import type { Manager } from "./manager.js";
import { workerOperationIdentity } from "./operation-receipt-helpers.js";
import type { Config, InputControl, Receipt } from "./types.js";

interface AnswerHost {
  manager: Pick<Manager, "events" | "socketTarget">;
  missionManagedSession(id: string): boolean;
  inputAuthority(id: string, res: Response): Promise<InputControl>;
}

type AnswerReceipt = Receipt & { result?: AnswerResult };

export class AnswerUnconfirmed extends Error {
  readonly code = "answer-unconfirmed";
  readonly status = 409;
}

export function externalSession(config: Pick<Config, "stateDir">, cmux: CmuxSessions | undefined, id: string) {
  return cmux && !existsSync(join(config.stateDir, "sessions", id, "meta.sealed")) ? cmux : undefined;
}

const answerSchema = z
  .object({
    requestId: z.uuid(),
    promptId: z.number().int().min(1),
    revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    option: z.number().int().min(0).max(50).optional(),
    text: z
      .string()
      .min(1)
      .max(32000)
      .regex(/^[^\x00-\x08\x0b-\x1f\x7f]*$/)
      .optional(),
  })
  .strict()
  .refine((b) => b.option !== undefined || b.text !== undefined, {
    message: "option or text is required",
  });

function confirmsClosure(state: unknown, result: unknown) {
  return state === "delivered" && result === "closed";
}

export function verifySessionAnswer(journal: Pick<Manager, "events">, id: string, body: z.infer<typeof answerSchema>): void {
  const types = new Set(["input-intent", "input-result"]);
  let cursor = 0;
  let matches = false;
  for (;;) {
    const page = journal.events(id, cursor, 200, types);
    for (const { type, data } of page.events) {
      if (data.requestId !== body.requestId) continue;
      if (type === "input-intent") matches = data.op === "answer" && data.promptId === body.promptId &&
        data.option === body.option && data.text === body.text && !data.delegation;
      if (type === "input-result" && matches && confirmsClosure(data.state, data.result)) return;
    }
    if (!page.more || page.cursor <= cursor) break;
    cursor = page.cursor;
  }
  throw new AnswerUnconfirmed("There is no matching closed prompt receipt.");
}

export async function deliverSessionAnswer(host: AnswerHost, external: CmuxSessions | undefined, res: Response,
  id: string, input: unknown, mode: "receipt" | "confirm" | "verify") {
  const body = answerSchema.parse(input);
  if (mode === "verify") return verifySessionAnswer(external ?? host.manager, id, body);
  const request = { op: "answer" as const, ...body };
  let receipt: AnswerReceipt;
  if (external) {
    receipt = await external.call<AnswerReceipt>(id, { ...request, actor: res.locals.actor, leaseId: res.locals.leaseId, ...workerOperationIdentity() });
  } else {
    const authority = host.missionManagedSession(id) ? { missionManaged: true as const, ...workerOperationIdentity() } : await host.inputAuthority(id, res);
    receipt = await workerCall<AnswerReceipt>(host.manager.socketTarget, id, { ...request, ...authority }, 12000);
  }
  const confirmed = receipt.requestId === body.requestId && confirmsClosure(receipt.state, receipt.result);
  if (mode === "confirm" && !confirmed) throw new AnswerUnconfirmed("The host did not confirm that the prompt closed.");
  return receipt;
}
