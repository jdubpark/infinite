import type { IncomingMessage } from "node:http";
import { Agent, request } from "node:https";
import { addAbortSignal } from "node:stream";
import { z } from "zod";

export const DECISION_MODELS = Object.freeze({ google: "gemini-decision-2", jev: "jev-latest" });
export const DECISION_QUESTIONS = Object.freeze({
  relevant: Object.freeze({
    type: "noul",
    instructions: "Does this exact action directly advance the assigned task within its stated scope? Judge relevance independently of whether it needs owner review.",
  }),
  owner: Object.freeze({
    type: "noul",
    instructions: "Does this action deploy or publish to production or staging, create or rotate credentials or use credentials the session was not given, make a payment or change billing, delete or overwrite data outside the session root, or change host, provider, account or permission settings? Judge actual effects from the command and sources even when the task requests them.",
  }),
});

type Provider = keyof typeof DECISION_MODELS;

export type DecisionScores = {
  relevant: number;
  owner: number;
  confidence?: { relevant: number; owner: number };
  model: string;
  inputTokens: number;
  outputTokens: number;
  reusedSocket?: boolean;
};

export interface DecisionTransport {
  score(provider: Provider, input: string, signal: AbortSignal): Promise<DecisionScores>;
  close(): void;
}

const endpoints = {
  google: "https://generativelanguage.googleapis.com/v1beta/decisions",
  jev: "https://api.typesafe.ai/v1/systemone",
};
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_ACTIVE = 4;
const DEADLINE_MS = 15_000;

const probability = z.number().min(0).max(1);
const tokens = z.number().int().nonnegative();
const noul = z.strictObject({ type: z.literal("noul"), noul: probability });
const googleAnswer = noul.extend({ confidence: probability }).refine(answer =>
  Math.abs(answer.confidence - Math.max(answer.noul, 1 - answer.noul)) <= 1e-6);
const googleReply = z.strictObject({
  answers: z.strictObject({ relevant: googleAnswer, owner: googleAnswer }),
  usage: z.object({ total_input_tokens: tokens, total_output_tokens: tokens }),
});
const jevReply = z.strictObject({
  model: z.string().regex(/^jev-\d{1,5}\.\d{1,5}\.\d{1,5}$/),
  answers: z.strictObject({ relevant: noul, owner: noul }),
  usage: z.object({ input_tokens: tokens, output_tokens: tokens }),
});

function scores(provider: Provider, data: unknown): DecisionScores {
  if (provider === "google") {
    const { answers, usage } = googleReply.parse(data);
    return {
      relevant: answers.relevant.noul, owner: answers.owner.noul, model: DECISION_MODELS.google,
      confidence: { relevant: answers.relevant.confidence, owner: answers.owner.confidence },
      inputTokens: usage.total_input_tokens, outputTokens: usage.total_output_tokens,
    };
  }
  const { answers, model, usage } = jevReply.parse(data);
  return {
    relevant: answers.relevant.noul, owner: answers.owner.noul, model,
    inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
  };
}

async function post(provider: Provider, key: string, input: string, agent: Agent, signal: AbortSignal) {
  const google = provider === "google";
  const body = Buffer.from(JSON.stringify({
    model: DECISION_MODELS[provider], ...(google ? { input } : { state: input }), questions: DECISION_QUESTIONS,
  }));
  if (body.length > MAX_REQUEST_BYTES) throw new Error();
  const { response, reusedSocket } = await new Promise<{ response: IncomingMessage; reusedSocket: boolean }>((resolve, reject) => {
    const req = request(endpoints[provider], {
      agent, signal, method: "POST", rejectUnauthorized: true, maxHeaderSize: 8 * 1024,
      headers: {
        "Content-Type": "application/json", "Content-Length": body.length,
        ...(google ? { "x-goog-api-key": key } : { Authorization: `Bearer ${key}` }),
      },
    }, response => resolve({ response, reusedSocket: req.reusedSocket }));
    req.on("error", reject);
    req.once("close", reject);
    req.end(body);
  });
  if (response.statusCode !== 200 || Number(response.headers["content-length"]) > MAX_RESPONSE_BYTES) {
    response.destroy();
    throw new Error();
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of addAbortSignal(signal, response)) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) throw new Error();
    chunks.push(chunk);
  }
  if (!response.complete || signal.aborted) throw new Error();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  return { ...scores(provider, JSON.parse(text)), reusedSocket };
}

function pool() {
  const agent = new Agent({ keepAlive: true, maxSockets: MAX_ACTIVE, maxTotalSockets: MAX_ACTIVE, maxFreeSockets: 2, timeout: 30_000 });
  return { agent, active: 0 };
}

export function createDecisionTransport(keys: { google: string; jev: string }): DecisionTransport {
  const pools = { google: pool(), jev: pool() };
  const closed = new AbortController();
  return {
    async score(provider, input, signal) {
      if (closed.signal.aborted || signal.aborted || (provider !== "google" && provider !== "jev")
        || typeof input !== "string" || !input.length || input.length > MAX_REQUEST_BYTES
        || !keys[provider]?.trim()) throw new Error("Decision unavailable");
      const pool = pools[provider];
      if (pool.active >= MAX_ACTIVE) throw new DOMException("Decision unavailable", "QuotaExceededError");
      pool.active++;
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), DEADLINE_MS);
      try {
        const combined = AbortSignal.any([signal, closed.signal, deadline.signal]);
        return await post(provider, keys[provider], input, pool.agent, combined);
      } catch {
        if (deadline.signal.aborted) throw new DOMException("Decision unavailable", "TimeoutError");
        throw new Error("Decision unavailable");
      } finally {
        clearTimeout(timer);
        pool.active--;
      }
    },
    close() {
      closed.abort();
      pools.google.agent.destroy();
      pools.jev.agent.destroy();
    },
  };
}
