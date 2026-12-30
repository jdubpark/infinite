import { EventEmitter } from "node:events";
import type { WorkbenchInputStream, WorkbenchOutputStream } from "../../packages/tui/src/runtime/runner.js";
import type { BoardSnapshot, DecisionQueueSnapshot, QueueDecision, WorkbenchApi } from "../../packages/tui/src/state/types.js";
import { VirtualTerminal } from "../../packages/tui/src/testing/virtual-terminal.js";

export class MockTtyInput extends EventEmitter implements WorkbenchInputStream {
  isTTY = true;
  rawMode = false;
  paused = false;
  resumed = false;
  encoding: BufferEncoding | null = null;

  setRawMode(mode: boolean): void {
    this.rawMode = mode;
  }

  resume(): void {
    this.paused = false;
    this.resumed = true;
  }

  pause(): void {
    this.paused = true;
  }

  setEncoding(encoding: BufferEncoding): void {
    this.encoding = encoding;
  }

  send(chunk: string): void {
    this.emit("data", chunk);
  }
}

export class MockTtyOutput extends EventEmitter implements WorkbenchOutputStream {
  isTTY = true;
  columns: number;
  rows: number;
  readonly chunks: string[] = [];
  readonly vt: VirtualTerminal;
  onWriteHook?: (chunk: string) => void;

  constructor(cols = 100, rows = 30) {
    super();
    this.columns = cols;
    this.rows = rows;
    this.vt = new VirtualTerminal(cols, rows);
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    this.vt.feed(chunk);
    this.onWriteHook?.(chunk);
    return true;
  }

  allOutput(): string {
    return this.chunks.join("");
  }
}

interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

export function makeMockApi(options: {
  board?: BoardSnapshot;
  decisions?: DecisionQueueSnapshot;
  sessions?: unknown[];
  delayMs?: number;
  onGet?: (path: string) => Promise<unknown> | unknown;
  onPost?: (path: string, body: unknown, attempt: number) => Promise<unknown> | unknown;
} = {}): { api: WorkbenchApi; requests: RecordedRequest[]; emit: (update: object) => void; refetch: () => void } {
  const requests: RecordedRequest[] = [];
  let emit: (update: object) => void = () => { throw new Error("No active event stream"); };
  const postAttempts = new Map<string, number>();
  const wait = async (ms: number, signal?: AbortSignal) => {
    if (ms <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      if (signal) {
        const onAbort = () => { clearTimeout(timer); reject(new Error("aborted")); };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  };
  const api: WorkbenchApi = {
    async request(path, body, signal, _headers, method) {
      requests.push({ method: method ?? (body === undefined ? "GET" : "POST"), path, body });
      if (options.delayMs) await wait(options.delayMs, signal);
      if (path.startsWith("/events")) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
            emit = update => controller.enqueue(encoder.encode(`data: ${JSON.stringify(update)}\n\n`));
            const close = () => { try { controller.close(); } catch { return; } };
            if (signal?.aborted) close();
            else signal?.addEventListener("abort", close, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("", { status: 200 });
    },
    async json<T>(path: string, body?: unknown, signal?: AbortSignal, _headers?: Record<string, string>, method?: string): Promise<T> {
      const resolvedMethod = method ?? (body === undefined ? "GET" : "POST");
      requests.push({ method: resolvedMethod, path, body });
      if (options.delayMs) await wait(options.delayMs, signal);
      if (resolvedMethod !== "GET") {
        const attempt = (postAttempts.get(path) ?? 0) + 1;
        postAttempts.set(path, attempt);
        if (options.onPost) {
          return (await options.onPost(path, body, attempt)) as T;
        }
        return { ok: true, id: `created-${attempt}` } as T;
      }
      if (options.onGet) {
        const custom = await options.onGet(path);
        if (custom !== undefined) return custom as T;
      }
      if (path === "/board") return (options.board ?? { items: [] }) as T;
      if (path === "/decision-queue" || path === "/decisions") return (options.decisions ?? { decisions: [] }) as T;
      if (path === "/sessions") return ({ sessions: options.sessions ?? [] }) as T;
      if (path === "/resources") return ({ capturedAt: "2026-12-16T00:00:00Z", cpuPercent: 12.5 }) as T;
      return {} as T;
    },
  };
  return { api, requests, emit: update => emit(update), refetch: () => emit({ topic: "refetch" }) };
}

export function makeDestructiveDecision(): QueueDecision {
  return {
    kind: "session",
    key: "session:sess-1:prompt:7",
    since: "2026-12-16T00:00:00Z",
    origin: { id: "sess-1", title: "Shell worker", projectId: "proj-1" },
    answerPath: "/sessions/sess-1/prompt",
    prompt: {
      id: 7,
      kind: "permission",
      title: "Run rm -rf /tmp/build?",
      options: [
        { index: 0, label: "Allow once", role: "accept" },
        { index: 1, label: "Reject", role: "reject" },
      ],
      acceptsText: false,
      destructive: { pattern: "rm -rf" },
      source: "hook",
    },
  };
}

export async function waitForCondition(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
