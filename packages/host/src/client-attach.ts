import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Receipt, Session, Status } from "./types.js";
import { createClientApi, HttpError, type ClientConfig } from "./client-api.js";
import { terminalConnection, TerminalAccessError, TerminalControlError, type TerminalPage } from "./client-transport.js";
import { draftTerminal } from "./client-draft.js";
import { localDraftStore } from "./client-draft-store.js";

export interface AttachMe {
  role: string;
  terminal?: { stream: boolean; raw: boolean; duplex?: boolean; snapshot?: boolean; control?: boolean };
}

const providerNames: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

const clean = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

function startupProgress() {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => { clearInterval(timer); timer = undefined; };
  return {
    start(message: string) {
      stop();
      const started = Date.now();
      process.stderr.write(`[Infinite] ${message}…\n`);
      timer = setInterval(() => process.stderr.write(`[Infinite] ${message}… ${Math.floor((Date.now() - started) / 1000)}s\n`), 2000);
      timer.unref();
    },
    stop,
  };
}

export function terminalRenderer() {
  let pending = "";
  return (text: string) => {
    pending += text;
    let rendered = "";
    while (pending) {
      const escape = pending.indexOf("\x1b");
      if (escape < 0) { rendered += pending; pending = ""; break; }
      rendered += pending.slice(0, escape); pending = pending.slice(escape);
      if (pending.length < 2) break;
      if (pending[1] === "[") {
        const csi = pending.match(/^\x1b\[[0-?]*[ -/]*[@-~]/)?.[0];
        if (!csi) { if (pending.length < 1024) break; pending = pending.slice(1); continue; }
        if (!/[cn]$/.test(csi) && csi !== "\x1b[?u" && !csi.endsWith("$p") && !/^\x1b\[(?:14|16|18|19|20|21)t$/.test(csi)) rendered += csi;
        pending = pending.slice(csi.length);
      } else if (pending[1] === "]") {
        const end = /\x07|\x1b\\/.exec(pending);
        if (!end) { if (pending.length < 65536) break; pending = ""; break; }
        const osc = pending.slice(0, end.index + end[0].length);
        if (!osc.startsWith("\x1b]52;") && !/^\x1b\](?:4|10|11|12);.*\?/.test(osc)) rendered += osc;
        pending = pending.slice(osc.length);
      } else { rendered += pending.slice(0, 2); pending = pending.slice(2); }
    }
    return rendered;
  };
}

export async function attach(config: ClientConfig, configFile: string, me: AttachMe, session: Session, watch: boolean, launched = false, returnOnDetach = false, externalSignal?: AbortSignal) {
  if (!me.terminal?.stream) throw new Error("Upgrade the host to a version with native CLI streaming support");
  if (!watch && !launched && !["running", "starting"].includes(session.status)) throw new Error("This process is no longer running. Use infinite monitor ID to replay its recording. A server reboot requires explicit provider-native recovery");
  const clientId = randomUUID(), api = createClientApi(config, clientId), abort = new AbortController();
  let render = terminalRenderer();
  const progress = startupProgress();
  const notice = (message: string) => process.stderr.write(`\r\n[Infinite] ${message}\r\n`);
  const screen = draftTerminal(localDraftStore(configFile, { ...config, sessionId: session.id, projectId: session.projectId, runtimeId: session.runtime?.id }, notice));
  let insertingDraft = false;
  let inputDelivered = Promise.resolve();
  let duplex: ReturnType<typeof terminalConnection> | undefined;
  let interactive = !watch && me.role === "owner", online = false, cursor = 0, queued = "", sending = false, warned = false;
  let initialControl = interactive, leasesSupported = false, controlPending = false;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined, handoffBusy = false, handoffNotice = "";
  let renewal: ReturnType<typeof setInterval> | undefined;
  let lastStatus: Status = session.status;
  let tailIncomplete = false;
  let restored = false;
  const stop = () => { restoreTerminal(); if (!returnOnDetach) process.exit(0); };
  if (externalSignal) {
    if (externalSignal.aborted) { abort.abort(); return; }
    externalSignal.addEventListener("abort", stop, { once: true });
  }
  const owner = me.role === "owner" && me.terminal.raw;
  const RESIZE_RETRY_MS = [250, 500, 1000];
  let resizeRetry: ReturnType<typeof setTimeout> | undefined, resizeAttempts = 0, resizeSeq = 0, resizeDeferred = false;
  let confirmedSize: { cols: number; rows: number } | undefined;
  const localSize = () => process.stdout.isTTY ? { cols: Math.max(20, Math.min(240, process.stdout.columns || 120)), rows: Math.max(5, Math.min(100, process.stdout.rows || 32)) } : undefined;
  const sameSize = (a?: { cols: number; rows: number }, b?: { cols: number; rows: number }) => Boolean(a && b && a.cols === b.cols && a.rows === b.rows);
  const stopResizeRetry = () => { clearTimeout(resizeRetry); resizeRetry = undefined; };
  const deferResize = () => { const pending = Boolean(resizeRetry), size = localSize(); stopResizeRetry(); resizeSeq++; if (pending || (size && !sameSize(confirmedSize, size))) { resizeDeferred = true; resizeAttempts = 0; } };
  const noteSize = (value?: { cols?: unknown; rows?: unknown }): value is { cols: number; rows: number } => {
    if (typeof value?.cols !== "number" || typeof value?.rows !== "number") return false;
    confirmedSize = { cols: value.cols, rows: value.rows }; return true;
  };
  const sendSize = () => {
    const size = localSize(); if (!size || abort.signal.aborted) return;
    if (!interactive || !online) { resizeDeferred = true; return; }
    resizeDeferred = false; const seq = ++resizeSeq;
    if (duplex) { try { duplex.resize(size.cols, size.rows); } catch { refusedResize(seq); } }
    else void api.json(`/sessions/${session.id}/resize`, size).then(() => { if (seq === resizeSeq) { confirmedSize = size; stopResizeRetry(); resizeAttempts = 0; resizeDeferred = false; } }, error => { if (seq === resizeSeq && (!(error instanceof HttpError) || error.status >= 500 || error.status === 408 || error.status === 429)) refusedResize(seq); });
  };
  const refusedResize = (seq = resizeSeq) => {
    if (seq !== resizeSeq || abort.signal.aborted) return;
    if (!interactive || !online) { deferResize(); return; }
    if (resizeRetry || resizeAttempts >= RESIZE_RETRY_MS.length) return;
    const attempt = resizeAttempts++;
    resizeRetry = setTimeout(() => { resizeRetry = undefined; if (!interactive || !online) { resizeDeferred = true; resizeAttempts = attempt; return; } sendSize(); }, RESIZE_RETRY_MS[attempt]);
    resizeRetry.unref();
  };
  const resize = () => {
    const size = localSize(); if (!size) return;
    stopResizeRetry(); resizeSeq++; resizeAttempts = 0;
    if (!interactive || !online) { resizeDeferred = true; return; }
    screen.resize(size.cols, size.rows); sendSize();
  };
  const loseControl = (message: string) => {
    clearInterval(renewal); renewal = undefined;
    queued = ""; interactive = false; deferResize();
    if (screen.pause()) notice("Unsent draft kept locally. Take control, then Ctrl+E to restore it.");
    notice(message);
  };
  const acquire = async (takeover = false) => {
    if (controlPending) { notice("Waiting for control acknowledgement…"); return; }
    controlPending = true;
    try {
      if (leasesSupported) {
        interactive = false; deferResize();
        notice(takeover ? "Taking control…" : "Requesting control…");
        await duplex!.control("claim", takeover);
        clearInterval(renewal);
        renewal = setInterval(() => {
          if (interactive && online && duplex) void duplex.control("renew").catch(error => {
            loseControl(error instanceof TerminalControlError ? error.message : "Control could not be renewed. Monitoring; press Enter to reconnect control.");
          });
        }, 10000);
        renewal.unref();
      }
      if (!online || abort.signal.aborted) return;
      interactive = true;
      notice("Interactive. Ctrl+G returns to monitoring; Ctrl+] detaches. Ctrl+E drafts locally."); resize();
    } catch (error) {
      loseControl(error instanceof TerminalControlError ? error.message : "Control was not confirmed. Monitoring; press Enter to try again.");
    } finally { controlPending = false; }
  };
  const monitor = () => {
    clearInterval(renewal); renewal = undefined;
    interactive = false; queued = ""; deferResize();
    if (screen.active) screen.pause();
    if (leasesSupported && duplex?.lease && !controlPending) {
      controlPending = true;
      void duplex.control("release").catch(() => {}).finally(() => { controlPending = false; });
    }
    notice("Monitoring. Enter enables interaction; Ctrl+T takes over; Ctrl+] detaches.");
  };
  const uncertain = (error?: unknown) => {
    if (abort.signal.aborted || !interactive) return;
    loseControl(error instanceof TerminalControlError ? error.message : "Input delivery is uncertain. Nothing was retried. Inspect the terminal, then press Enter to enable input again.");
  };
  const scheduleHandoff = (delayMs: number) => {
    if (abort.signal.aborted) return;
    handoffTimer = setTimeout(() => { void checkHandoff(); }, delayMs);
    handoffTimer.unref();
  };
  const checkHandoff = async () => {
    if (handoffBusy || abort.signal.aborted) return;
    handoffBusy = true;
    let nextPollMs = 5000;
    try {
      const handoff = await api.json<{ status: string; reason?: string; teamId?: string }>(`/sessions/${session.id}/handoff`, undefined, AbortSignal.timeout(5000));
      if (["requested", "waiting-for-control", "stopping", "creating", "blocked"].includes(handoff.status)) nextPollMs = 1000;
      if (handoff.status === "blocked") {
        const message = `Agent handoff is blocked${handoff.reason ? `: ${clean(handoff.reason)}` : ". Inspect the session before continuing."}`;
        if (handoffNotice !== message) notice(handoffNotice = message);
        return;
      }
      if (!["requested", "waiting-for-control", "stopping", "creating", "started"].includes(handoff.status)) return;
      if (handoff.status === "started" || handoff.status === "creating") {
        const message = `Agent handoff ${handoff.status}${handoff.teamId ? ` · team ${clean(handoff.teamId)}` : ""}.`;
        if (handoffNotice !== message) notice(handoffNotice = message);
        stop();
      } else if (screen.active || screen.hasUnsentDraft) {
        const message = `Agent handoff is waiting${handoff.teamId ? ` for team ${clean(handoff.teamId)}` : ""} because this terminal has an unsent local draft. Insert or discard it explicitly, then detach with Ctrl+]; the host will not send or discard it.`;
        if (handoffNotice !== message) notice(handoffNotice = message);
        return;
      } else {
        if (["requested", "waiting-for-control"].includes(handoff.status) && duplex?.lease && leasesSupported && !controlPending) {
          controlPending = true;
          try { await duplex.control("release"); }
          catch { notice("Agent handoff is waiting for this terminal's control lease. Detach with Ctrl+] after checking the terminal."); return; }
          finally { controlPending = false; }
        }
        const message = `Agent handoff accepted${handoff.teamId ? ` · team ${clean(handoff.teamId)}` : ""}. Releasing this terminal and detaching; any other device lease remains untouched.`;
        notice(message);
        stop();
      }
    } catch {}
    finally { handoffBusy = false; scheduleHandoff(nextPollMs); }
  };
  const send = async () => {
    if (sending) return;
    sending = true;
    try {
      while (queued && interactive && online && !abort.signal.aborted) {
        const text = queued.slice(0, 8192); queued = queued.slice(text.length);
        if (duplex) { void duplex.raw(text).catch(uncertain); continue; }
        const receipt = await api.json<Receipt>(`/sessions/${session.id}/raw`, { requestId: randomUUID(), text }, abort.signal);
        if (receipt.state !== "delivered") throw new Error("Uncertain input");
      }
    } catch { uncertain(); } finally { sending = false; }
  };
  const input = (data: string) => {
    if (data.includes("\x1d")) { stop(); return; }
    if (screen.active) {
      if (data === "\x1b" || data === "\x03") { screen.finish(false); return; }
      if (data === "\x18") { screen.discard(); return; }
      if (data === "\x12") { screen.reviewed(); return; }
      if (data === "\x13") {
        if (!online || !interactive || lastStatus !== "running") { notice("Draft kept locally. Reconnect and enable interaction before inserting it."); return; }
        const draft = screen.finish(true);
        if (draft) {
          const { text, requestId } = draft;
          insertingDraft = true;
          const insertion = duplex ? duplex.input(text, requestId) : inputDelivered.then(async () => {
            if (!online || !interactive) throw new Error("Terminal disconnected");
            const receipt = await api.json<Receipt>(`/sessions/${session.id}/input`, { requestId, text, submit: false, force: true }, abort.signal);
            if (receipt.state !== "delivered") throw new Error("Uncertain draft insertion");
          });
          void insertion.then(() => screen.inserted()).catch(error => {
            if (error instanceof TerminalControlError) screen.refused();
            uncertain(error);
          }).finally(() => { insertingDraft = false; });
        }
        return;
      }
      if (data.includes("\x07")) { monitor(); return; }
      screen.input(data); return;
    }
    if (insertingDraft) { notice("Waiting for draft insertion. Input is disabled until delivery is confirmed."); return; }
    if (data === "\x05" && interactive && owner) { screen.open(); return; }
    if (!interactive) {
      if (data === "\x03") { stop(); return; }
      if (data === "\r" || data === "\n" || data === "\x14") {
        if (!online) notice("Disconnected. Input is disabled until the recording reconnects.");
        else if (!owner) notice("Read-only device. Pair an owner key to interact through the native terminal.");
        else if (lastStatus !== "running") notice("This process is not running.");
        else void acquire(data === "\x14");
      }
      return;
    }
    if (data.includes("\x07")) { monitor(); return; }
    if (!online) return;
    if (queued.length + data.length > 65536) { queued = ""; interactive = false; deferResize(); notice("Input buffer limit reached. Check the terminal before continuing."); return; }
    queued += data; if (!sending) inputDelivered = send();
  };
  notice(`${clean(session.title)} · ${session.id} · ${config.origin}\n${interactive ? "Interactive. Ctrl+E drafts locally; Ctrl+G monitors; Ctrl+] detaches; Ctrl+C interrupts the agent." : "Monitoring. Enter enables interaction; Ctrl+] detaches."}`);
  process.stdin.setEncoding("utf8");
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on("data", input); process.stdin.resume();
  process.stdout.on("resize", resize);
  process.on("SIGTERM", stop); process.on("SIGINT", stop); process.on("SIGHUP", stop);
  scheduleHandoff(1000);
  try {
    while (!abort.signal.aborted) {
      const stalled = new AbortController();
      let watchdog = setTimeout(() => stalled.abort(), 20000);
      const signal = AbortSignal.any([abort.signal, stalled.signal]);
      try {
        if (!warned) progress.start(`Connecting to ${providerNames[session.provider] ?? session.provider} terminal`);
        duplex = me.terminal.duplex ? terminalConnection(config.origin, config.token, session.id, cursor, signal, { clientId, snapshot: me.terminal.snapshot, control: me.terminal.control }) : undefined;
        async function* legacyPages(): AsyncGenerator<TerminalPage> {
          const response = await api.request(`/sessions/${session.id}/stream?after=${cursor}`, undefined, signal);
          let buffer = "";
          const decoder = new TextDecoder();
          for await (const chunk of response.body!) {
            buffer += decoder.decode(chunk, { stream: true });
            if (buffer.length > 4 * 1024 * 1024) throw new Error("Oversized recording frame");
            let newline: number;
            while ((newline = buffer.indexOf("\n")) !== -1) {
              const page = JSON.parse(buffer.slice(0, newline)) as TerminalPage;
              buffer = buffer.slice(newline + 1); yield page;
            }
          }
        }
        for await (const page of duplex ? duplex.pages() : legacyPages()) {
            clearTimeout(watchdog); watchdog = setTimeout(() => stalled.abort(), 20000);
            if (page.error) throw new Error("Stream interrupted");
            if (page.resizeRefusal) refusedResize();
            else if (page.refusal) loseControl(new TerminalControlError(page.refusal.code).message);
            if (page.snapshot) {
              render = terminalRenderer(); noteSize(page.snapshot);
              await screen.snapshot(render(page.snapshot.ansi), page.snapshot.cols, page.snapshot.rows); progress.stop();
            } else if (noteSize(page.open) && !interactive) screen.resize(page.open.cols, page.open.rows);
            for (const event of page.events ?? []) {
              if (event.type === "lifecycle" && noteSize(event.data) && !interactive) screen.resize(event.data.cols, event.data.rows);
              if (event.type === "output") { const text = render(String(event.data.text)); if (text) { progress.stop(); await screen.output(text); } }
            }
            if (page.cursor !== undefined) cursor = page.cursor;
            if (page.state) { lastStatus = page.state.status; if (page.state.exitCode !== undefined) process.exitCode = page.state.exitCode; noteSize(page.state.terminalSize); }
            if (page.state?.outputTailIncomplete) tailIncomplete = true;
            if (!online && page.state) {
              progress.stop(); online = true;
              leasesSupported = Boolean(duplex && me.terminal.control && page.state.capabilities?.inputControl);
              interactive = false;
              if (warned) notice("Reconnected to the same session. Monitoring; press Enter to steer.");
              else if (lastStatus === "running") {
                if (initialControl) await acquire();
                notice(`Live session connected. ${interactive ? "Interactive." : "Monitoring; press Enter to steer; Ctrl+T to take over."}`);
              }
              initialControl = false; warned = false;
            }
            if (interactive && online && resizeDeferred && !resizeRetry) resize();
        }
        if (["exited", "unavailable"].includes(lastStatus)) { notice(`Session ${lastStatus}. The recording remains on the host${tailIncomplete ? ", but may be missing the session's last output" : ""}.`); break; }
        throw new Error("Stream ended");
      } catch (error) {
        if (abort.signal.aborted) break;
        if (error instanceof TerminalAccessError || (error instanceof HttpError && [400, 401, 403, 404].includes(error.status))) throw error;
        progress.stop();
        online = false; interactive = false; queued = ""; deferResize();
        initialControl = false; clearInterval(renewal); renewal = undefined;
        if (screen.pause()) notice("Unsent draft kept locally. After reconnecting, press Enter to interact, then Ctrl+E to restore it.");
        if (!warned) notice("Connection lost. Cloud execution continues. Reconnecting; input is disabled and will not be replayed.");
        warned = true;
        await delay(1500, undefined, { signal: abort.signal }).catch(() => {});
      } finally { clearTimeout(watchdog); stalled.abort(); duplex = undefined; }
    }
  } finally { restoreTerminal(); }
  function restoreTerminal() {
    if (restored) return;
    restored = true;
    progress.stop(); clearInterval(renewal); clearTimeout(handoffTimer); stopResizeRetry(); abort.abort(); queued = ""; screen.dispose();
    process.stdin.off("data", input); process.stdin.pause();
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdout.off("resize", resize);
    process.off("SIGTERM", stop); process.off("SIGINT", stop); process.off("SIGHUP", stop);
    externalSignal?.removeEventListener("abort", stop);
    if (process.stdout.isTTY) process.stdout.write("\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1049l\x1b[?25h\x1b[0m\r\n");
  }
}
