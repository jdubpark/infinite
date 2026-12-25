import { randomUUID } from "node:crypto";
import { RemoteError, type RemoteTerminal, type TerminalInput } from "@infinite/remote";
import { NoAnswerError, requireDirect, type ClientTransport } from "./client-api.js";
import { replyDeadline } from "./deadline.js";
import type { ControlLease, Event, Receipt, TerminalOpen, TerminalSnapshot, WorkerState } from "./types.js";

export type TerminalPage = {
  open?: TerminalOpen;
  events?: Event[]; cursor?: number; more?: boolean;
  cols?: number; rows?: number;
  state?: Pick<WorkerState, "status" | "pid" | "exitCode" | "outputTailIncomplete" | "control" | "capabilities" | "runtime" | "nativeSession" | "terminalSize">;
  snapshot?: TerminalSnapshot; receipt?: Receipt; error?: string;
  requestId?: string; control?: ControlLease | null;
  refusal?: { requestId?: string; code: string; error?: string };
  resizeRefusal?: { requestId?: string; code: string; error?: string };
};
export class TerminalAccessError extends Error {}
export class TerminalControlError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? (code === "control-busy" ? "Another device controls this session. Press Ctrl+T to take over." : "Control changed or expired. This input was not sent."));
  }
}

export type TerminalControlAction = "claim" | "renew" | "release";
type ConnectionOptions = { snapshot?: boolean; control?: boolean; clientId?: string };
export function terminalConnection(transport: ClientTransport, sessionId: string, after: number, signal: AbortSignal, options: ConnectionOptions = {}) {
  let socket: WebSocket | undefined, terminal: RemoteTerminal | undefined;
  let ended = false, error: Error | undefined, wake: (() => void) | undefined, bytes = 0, pendingBytes = 0;
  let lease: ControlLease | null = null;
  const queue: { page: TerminalPage; size: number }[] = [];
  const pending = new Map<string, { op: "raw" | "input"; timer: ReturnType<typeof setTimeout>; size: number; resolve: () => void; reject: (error: Error) => void }>();
  const controls = new Map<string, { timer: ReturnType<typeof setTimeout>; resolve: (lease: ControlLease | null) => void; reject: (error: Error) => void }>();
  const finish = (reason?: Error) => {
    if (ended) return;
    ended = true; error = reason;
    signal.removeEventListener("abort", abort);
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error("Input delivery is uncertain")); }
    for (const item of controls.values()) { clearTimeout(item.timer); item.reject(new Error("Control acknowledgement was not received")); }
    pending.clear(); controls.clear(); pendingBytes = 0; lease = null;
    wake?.();
  };
  const fail = (reason: Error) => {
    finish(reason);
    socket?.close();
    try { terminal?.close(); } catch {}
  };
  const abort = () => fail(new Error("Terminal disconnected"));
  const receive = (data: string | Record<string, unknown>) => {
    if (ended) return;
    try {
      const page: TerminalPage = typeof data === "string" ? JSON.parse(data) : data;
      if (page.receipt) {
        const item = pending.get(page.receipt.requestId);
        const queued = item?.op === "raw" && page.receipt.state === "uncertain" && page.receipt.accepted === true;
        if (!item || page.receipt.state !== "delivered" && !queued)
          throw new Error("Uncertain input receipt");
        pending.delete(page.receipt.requestId); clearTimeout(item.timer); pendingBytes -= item.size; item.resolve();
        return;
      }
      if (page.requestId && Object.hasOwn(page, "control")) {
        const item = controls.get(page.requestId);
        if (!item) throw new Error("Unexpected control response");
        controls.delete(page.requestId); clearTimeout(item.timer); lease = page.control ?? null; item.resolve(lease);
        return;
      }
      if (page.refusal) {
        const id = page.refusal.requestId, refusal = new TerminalControlError(page.refusal.code, page.refusal.error);
        if (page.refusal.code === "control-lost") lease = null;
        const input = id ? pending.get(id) : undefined, control = id ? controls.get(id) : undefined;
        if (input) { pending.delete(id!); clearTimeout(input.timer); pendingBytes -= input.size; input.reject(refusal); return; }
        if (control) { controls.delete(id!); clearTimeout(control.timer); control.reject(refusal); return; }
      }
      const size = Buffer.byteLength(typeof data === "string" ? data : JSON.stringify(page));
      if (bytes + size > 8 * 1024 * 1024) throw new Error("Terminal output buffer limit reached");
      queue.push({ page, size }); bytes += size; wake?.();
    } catch { fail(new Error("Terminal stream interrupted")); }
  };
  const onClose = ({ code }: { code: number }) => finish(code === 1000 ? undefined : code === 1008 ? new TerminalAccessError("Terminal access was refused. Check the paired device key and its role.") : new Error("Terminal disconnected"));
  if (transport.kind === "relay") {
    void transport.remote.openTerminal(sessionId, {
      clientId: options.clientId ?? randomUUID(), after, snapshot: !!options.snapshot, onMessage: receive, onClose,
    }).then(stream => {
      if (ended) stream.close();
      else terminal = stream;
    }).catch(error => {
      if (error instanceof RemoteError && error.code === "handshake-closed") fail(new NoAnswerError(error.message, error.code));
      else if (error instanceof RemoteError && (error.status === 401 || error.status === 403 || error.code === "device-refused")) onClose({ code: 1008 });
      else fail(new Error("Terminal connection failed"));
    });
  } else {
    const { origin, token } = requireDirect(transport);
    const url = new URL(`/api/sessions/${sessionId}/terminal?after=${after}`, origin);
    if (options.snapshot) url.searchParams.set("snapshot", "1");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const direct = socket = new WebSocket(url);
    direct.addEventListener("open", () => {
      if (ended) { direct.close(); return; }
      direct.send(JSON.stringify({ token, ...(options.control ? { clientId: options.clientId ?? randomUUID() } : {}) }));
    });
    direct.addEventListener("message", event => {
      if (typeof event.data !== "string") return fail(new Error("Terminal stream interrupted"));
      receive(event.data);
    });
    direct.addEventListener("error", () => fail(new Error("Terminal connection failed")));
    direct.addEventListener("close", onClose);
  }
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const send = (value: TerminalInput) => {
    if (ended) throw new Error("Terminal disconnected");
    if (terminal) return terminal.send(value);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error("Terminal disconnected");
    socket.send(JSON.stringify(value));
  };
  const write = (op: "raw" | "input", text: string, requestId: string = randomUUID()): Promise<void> => {
    const size = Buffer.byteLength(text);
    if (pendingBytes + size > 256 * 1024 || pending.size >= 128 || (socket?.bufferedAmount ?? 0) > 256 * 1024) return Promise.reject(new Error("Input buffer limit reached"));
    return new Promise<void>((resolve, reject) => {
      const timer = replyDeadline(15000, () => { if (pending.has(requestId)) fail(new Error("Terminal acknowledgement timed out")); });
      timer.unref();
      pending.set(requestId, { op, timer, size, resolve, reject }); pendingBytes += size;
      const fields = { requestId, text, ...(lease ? { leaseId: lease.id } : {}) };
      try { send(op === "input" ? { op, ...fields, submit: false } : { op, ...fields }); }
      catch (error) { pending.delete(requestId); clearTimeout(timer); pendingBytes -= size; reject(error); }
    });
  };
  function control(action: "claim", takeover?: boolean): Promise<ControlLease | null>;
  function control(action: TerminalControlAction, takeover?: false): Promise<ControlLease | null>;
  function control(action: TerminalControlAction, takeover = false): Promise<ControlLease | null> {
    const requestId = randomUUID();
    if (controls.size >= 4) return Promise.reject(new Error("A control request is already pending"));
    return new Promise((resolve, reject) => {
      const timer = replyDeadline(15000, () => { if (controls.has(requestId)) fail(new Error("Terminal acknowledgement timed out")); });
      timer.unref();
      controls.set(requestId, { timer, resolve, reject });
      try {
        send(action === "claim"
          ? { op: "control", requestId, action, ...(lease ? { leaseId: lease.id } : {}), ...(takeover ? { takeover: true } : {}) }
          : { op: "control", requestId, action, ...(lease ? { leaseId: lease.id } : {}) });
      }
      catch (error) { controls.delete(requestId); clearTimeout(timer); reject(error); }
    });
  }
  return {
    get lease() { return lease; },
    control,
    async *pages(): AsyncGenerator<TerminalPage> {
      try {
        while (!ended || queue.length) {
          const item = queue.shift();
          if (item) { bytes -= item.size; yield item.page; continue; }
          await new Promise<void>(resolve => { wake = resolve; }); wake = undefined;
        }
        if (error) throw error;
      } finally { abort(); }
    },
    raw: (text: string) => write("raw", text),
    input: (text: string, requestId?: string) => write("input", text, requestId),
    resize(cols: number, rows: number) { send({ op: "resize", cols, rows, ...(lease ? { leaseId: lease.id } : {}) }); },
    close: abort,
  };
}
