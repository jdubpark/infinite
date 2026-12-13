export type TranscriptProvider = "claude" | "codex" | "antigravity";

export interface TranscriptMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  toolName?: string;
  ts?: string;
}

type Json = Record<string, any>;
const object = (value: unknown): Json => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const array = (value: unknown): Json[] => Array.isArray(value) ? value.map(object) : [];
const string = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;

const INJECTED = /^(?:<environment_context>|<user_instructions>|# AGENTS\.md|<permissions instructions>|<INSTRUCTIONS>)/;

function textContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  return array(content).flatMap((block) => {
    if (["text", "input_text", "output_text"].includes(block.type) && typeof block.text === "string") return [block.text];
    if (["image", "input_image"].includes(block.type)) return ["[image]"];
    return [];
  }).join("\n").trim();
}

function userText(text: string): string {
  const command = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (command) return [command[1].trim(), /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1].trim()].filter(Boolean).join(" ");
  const cleaned = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  return /^<(?:local-command-(?:stdout|stderr|caveat)|command-message|bash-stdout|bash-stderr|task-notification|user-prompt-submit-hook)[\s>]/.test(cleaned) ? "" : cleaned;
}

function toolText(name: string, input: unknown): string {
  const data = object(input);
  const text = string(data.command) ?? string(data.cmd) ?? string(data.file_path) ?? string(data.path) ?? string(data.description) ?? string(data.prompt);
  return text ? text.slice(0, 2000) : name;
}

export function parseTranscriptRecord(raw: string, provider: TranscriptProvider, offset: number): TranscriptMessage[] {
  let row: unknown;
  try { row = JSON.parse(raw); } catch { return []; }
  return parseTranscriptRow(row, provider, offset);
}

export function parseTranscriptRow(value: unknown, provider: TranscriptProvider, offset: number): TranscriptMessage[] {
  const row = object(value);
  if (provider === "antigravity") {
    const step = row.step_index;
    if (!Number.isSafeInteger(step) || step < 0 || row.status !== "DONE") return [];
    const id = `step-${step}`;
    const ts = string(row.created_at);
    const content = string(row.content);
    if (row.type === "USER_INPUT" && row.source === "USER_EXPLICIT") {
      const text = userText(content ?? "");
      return text && !INJECTED.test(text) ? [{ id, role: "user", text, ts }] : [];
    }
    if (row.type !== "PLANNER_RESPONSE" || row.source !== "MODEL") return [];
    const messages: TranscriptMessage[] = content ? [{ id, role: "assistant", text: content, ts }] : [];
    array(row.tool_calls).forEach((call, index) => {
      const name = string(call.name);
      if (name) messages.push({ id: `${id}:${index}`, role: "tool", text: toolText(name, call.args), toolName: name, ts });
    });
    return messages;
  }
  const ts = string(row.timestamp);
  if (provider === "claude") {
    if (row.isSidechain || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return [];
    const id = string(row.uuid) ?? `line-${offset}`;
    if (row.type === "attachment" && row.attachment?.type === "queued_command") {
      const text = userText(string(row.attachment.prompt) ?? "");
      return text ? [{ id, role: "user", text, ts }] : [];
    }
    if (row.type === "user") {
      const text = userText(textContent(row.message?.content));
      return text ? [{ id, role: "user", text, ts }] : [];
    }
    if (row.type !== "assistant") return [];
    const content = row.message?.content;
    if (typeof content === "string") return content.trim() ? [{ id, role: "assistant", text: content.trim(), ts }] : [];
    return array(content).flatMap((block, i): TranscriptMessage[] => {
      if (block.type === "text" && string(block.text)) return [{ id: `${id}:${i}`, role: "assistant", text: block.text, ts }];
      if (block.type === "tool_use" && string(block.name)) return [{ id: `${id}:${i}`, role: "tool", text: toolText(block.name, block.input), toolName: block.name, ts }];
      return [];
    });
  }
  if (row.type !== "response_item") return [];
  const payload = object(row.payload);
  const id = string(payload.id) ?? `line-${offset}`;
  if (payload.type === "message" && ["user", "assistant"].includes(payload.role)) {
    const text = textContent(payload.content);
    const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
    if (payload.role === "user" && (Array.isArray(kinds) ? !kinds.includes("user.text") : INJECTED.test(text))) return [];
    if (payload.role === "assistant" && payload.channel === "analysis") return [];
    return text ? [{ id, role: payload.role, text, ts }] : [];
  }
  const name = string(payload.name) ?? "tool";
  if (payload.type === "function_call") {
    let input: unknown;
    try { input = JSON.parse(payload.arguments); } catch { input = {}; }
    return [{ id, role: "tool", text: toolText(name, input), toolName: name, ts }];
  }
  if (payload.type === "custom_tool_call") return [{ id, role: "tool", text: (string(payload.input) ?? name).slice(0, 2000), toolName: name, ts }];
  return [];
}

export const MAX_RECORDED_MESSAGE = 16 * 1024;
const MAX_PARTIAL_LINE = 4 * 1024 * 1024;

const isPlainObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function extractTranscriptQuotaPayloads(provider: TranscriptProvider, rawLineOrRow: unknown): unknown[] {
  let parsed: unknown = rawLineOrRow;
  if (typeof rawLineOrRow === "string") {
    const trimmed = rawLineOrRow.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!isPlainObject(parsed)) return [];
  const row = parsed;
  if (provider === "claude") {
    if (
      row.type === "rate_limit_event"
      || isPlainObject(row.rate_limit_info)
      || isPlainObject(row.rateLimitInfo)
      || isPlainObject(row.rateLimits)
      || isPlainObject(row.rate_limits)
    ) {
      return [row];
    }
    return [];
  }
  if (provider === "codex") {
    const payload = isPlainObject(row.payload) ? row.payload : undefined;
    if (row.type === "event_msg" && payload?.type === "token_count") {
      const info = isPlainObject(payload.info) ? payload.info : undefined;
      const limits = isPlainObject(payload.rate_limits)
        ? payload.rate_limits
        : isPlainObject(payload.rateLimits)
          ? payload.rateLimits
          : isPlainObject(info?.rate_limits)
            ? info.rate_limits
            : isPlainObject(info?.rateLimits)
              ? info.rateLimits
              : isPlainObject(row.rate_limits)
                ? row.rate_limits
                : isPlainObject(row.rateLimits)
                  ? row.rateLimits
                  : undefined;
      if (limits) return [{ rate_limits: limits }];
      const byId = isPlainObject(payload.rateLimitsByLimitId)
        ? payload.rateLimitsByLimitId
        : isPlainObject(payload.rate_limits_by_limit_id)
          ? payload.rate_limits_by_limit_id
          : isPlainObject(info?.rateLimitsByLimitId)
            ? info.rateLimitsByLimitId
            : isPlainObject(info?.rate_limits_by_limit_id)
              ? info.rate_limits_by_limit_id
              : undefined;
      return byId ? [{ rate_limits_by_limit_id: byId }] : [];
    }
    if (row.type === "token_count") {
      const info = isPlainObject(row.info) ? row.info : undefined;
      const limits = isPlainObject(row.rate_limits)
        ? row.rate_limits
        : isPlainObject(row.rateLimits)
          ? row.rateLimits
          : isPlainObject(info?.rate_limits)
            ? info.rate_limits
            : isPlainObject(info?.rateLimits)
              ? info.rateLimits
              : undefined;
      if (limits) return [{ rate_limits: limits }];
      const byId = isPlainObject(row.rateLimitsByLimitId)
        ? row.rateLimitsByLimitId
        : isPlainObject(row.rate_limits_by_limit_id)
          ? row.rate_limits_by_limit_id
          : isPlainObject(info?.rateLimitsByLimitId)
            ? info.rateLimitsByLimitId
            : isPlainObject(info?.rate_limits_by_limit_id)
              ? info.rate_limits_by_limit_id
              : undefined;
      return byId ? [{ rate_limits_by_limit_id: byId }] : [];
    }
    const directLimits = isPlainObject(row.rate_limits)
      ? row.rate_limits
      : isPlainObject(row.rateLimits)
        ? row.rateLimits
        : undefined;
    if (directLimits) return [{ rate_limits: directLimits }];
    return [];
  }
  return [];
}

export class TranscriptTail {
  offset = 0;
  dropped = false;
  discarded = 0;
  private partial = "";
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  constructor(
    readonly provider: TranscriptProvider,
    private readonly remember = 4096,
    private readonly onRow?: (row: unknown) => void,
    private readonly onQuotaObservation?: (payload: unknown) => void,
  ) {}

  get pending(): boolean {
    return this.partial.length > 0;
  }

  ingest(text: string): TranscriptMessage[] {
    this.offset += Buffer.byteLength(text);
    let buffer = this.partial + text;
    const messages: TranscriptMessage[] = [];
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let row: unknown;
      try { row = JSON.parse(line); } catch {
        if (line.trim()) this.discarded += 1;
        continue;
      }
      if (this.onRow) {
        try { this.onRow(row); } catch {}
      }
      if (this.onQuotaObservation) {
        for (const observation of extractTranscriptQuotaPayloads(this.provider, row)) {
          try { this.onQuotaObservation(observation); } catch {}
        }
      }
      for (const message of parseTranscriptRow(row, this.provider, this.offset)) {
        if (this.seen.has(message.id)) continue;
        this.seen.add(message.id); this.order.push(message.id);
        if (this.order.length > this.remember) this.seen.delete(this.order.shift()!);
        messages.push({ ...message, text: message.text.slice(0, MAX_RECORDED_MESSAGE) });
      }
    }
    if (buffer.length > MAX_PARTIAL_LINE) {
      buffer = "";
      this.dropped = true;
    }
    this.partial = buffer;
    return messages;
  }
}
