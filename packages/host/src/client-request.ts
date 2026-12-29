import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ClientApi } from "./client-api.js";

type Options = Record<string, string | boolean>;

export const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function requestIdFrom(options: Options): string {
  const given = options["--request-id"];
  if (given === undefined) return randomUUID();
  const id = z.uuid().toLowerCase().safeParse(given);
  if (!id.success) throw new Error("Give --request-id as a UUID.");
  return id.data;
}

export function revisionFrom(options: Options, current: number): number {
  const given = options["--revision"];
  if (given === undefined) return current;
  if (!/^[1-9][0-9]{0,8}$/.test(String(given))) throw new Error("Give --revision as a whole number of 1 or more.");
  return Number(given);
}

function commandLine(words: string[], options: Options): string {
  const parts = Object.entries(options).flatMap(([name, value]) => value === true ? [name] : [name, String(value)]);
  return ["infinite", ...words, ...parts].map(part => /^[\w@:,./-]+$/.test(part) ? part : shellQuote(part)).join(" ");
}

export async function sendOnce<T>(
  api: Pick<ClientApi, "json">,
  path: string,
  body: { requestId: string; revision?: number },
  command: { words: string[]; options: Options; inspect: string[] },
): Promise<T> {
  try { return await api.json<T>(path, body); }
  catch (error) {
    const { status, code } = error as { status?: unknown; code?: unknown };
    const unclear = status === 408 || code === "response-too-large" || (status === 409 && code === undefined);
    if (typeof status === "number" && status < 500 && !unclear) throw error;
    const { words, options, inspect } = command, config = options["--client-config"];
    const identity = { "--request-id": body.requestId, ...(body.revision === undefined ? {} : { "--revision": String(body.revision) }) };
    throw new Error([
      `The host did not confirm this request, and it may have applied it. ${(error as Error).message}`,
      `See the current state: ${commandLine(inspect, config === undefined ? {} : { "--client-config": config })}`,
      `Send the same request again, which the host applies once at most: ${commandLine(words, { ...options, ...identity })}`,
    ].join("\n  "));
  }
}
