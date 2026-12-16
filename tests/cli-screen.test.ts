import assert from "node:assert/strict";
import test from "node:test";
import { openCliScreen, type CliScreenOptions } from "../packages/host/src/cli-screen.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const OPENED = ["<enter>", "raw true"];
const RESTORED = ["raw false", "pause", "<leave>", "after"];
const listeners = () => [process.stdin.listenerCount("data"), process.stdout.listenerCount("resize"), ...SIGNALS.map(signal => process.listenerCount(signal))];
const deliver = (signal: NodeJS.Signals) => { (process.listeners(signal).at(-1) as () => void)(); };

function patchStdin(log: string[], refuseRaw: boolean): () => void {
  const stdin = process.stdin as unknown as Record<string, unknown>;
  const stubs: Record<string, (on?: boolean) => unknown> = {
    setRawMode: on => { if (on && refuseRaw) throw new Error("raw mode refused"); log.push(`raw ${on}`); return process.stdin; },
    setEncoding: () => process.stdin, resume: () => process.stdin, pause: () => { log.push("pause"); return process.stdin; },
  };
  const saved = Object.keys(stubs).map(key => [key, Object.getOwnPropertyDescriptor(stdin, key)] as const);
  for (const [key, value] of Object.entries(stubs)) Object.defineProperty(stdin, key, { configurable: true, writable: true, value });
  return () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(stdin, key, descriptor);
      else delete stdin[key];
    }
  };
}

function open(extra: Partial<CliScreenOptions> = {}, refuseRaw = false) {
  const log: string[] = [];
  const unpatch = patchStdin(log, refuseRaw);
  try {
    const close = openCliScreen({
      write: chunk => { log.push(chunk); }, enter: "<enter>", leave: "<leave>", onData: () => {}, onResize: () => {},
      onStop: () => { log.push("stop"); }, onError: error => { log.push(`error ${(error as Error).message}`); },
      afterRestore: () => { log.push("after"); }, raise: signal => { log.push(`raise ${signal}`); }, ...extra,
    });
    return { log, close, done: () => { try { close(); } catch {} unpatch(); } };
  } catch (error) {
    unpatch();
    throw Object.assign(error as Error, { log });
  }
}

test("the first signal asks for a stop, and close restores once and ends with SIGTERM or SIGHUP", () => {
  for (const signal of [undefined, ...SIGNALS]) {
    const before = listeners();
    const { log, close, done } = open();
    try {
      assert.deepEqual([log, listeners()], [OPENED, before.map(count => count + 1)]);
      if (signal) deliver(signal);
      const stopped = [...OPENED, ...(signal ? ["stop"] : [])];
      assert.deepEqual([log, listeners()], [stopped, before.map(count => count + 1)], `${signal} waits for the caller`);
      close();
      close();
      assert.deepEqual([log, listeners()], [[...stopped, ...RESTORED, ...(signal && signal !== "SIGINT" ? [`raise ${signal}`] : [])], before], `${signal} then close`);
    } finally {
      done();
    }
  }
});

test("a second delivery of any signal restores the terminal at once and raises that signal once", () => {
  for (const first of SIGNALS) {
    for (const second of SIGNALS) {
      const before = listeners();
      const { log, close, done } = open();
      try {
        deliver(first);
        deliver(second);
        const forced = [...OPENED, "stop", ...RESTORED, `raise ${second}`];
        assert.deepEqual([log, listeners()], [forced, before], `${first} then ${second}`);
        close();
        assert.deepEqual(log, forced, `${first} then ${second}, then close`);
      } finally {
        done();
      }
    }
  }
});

test("a failed setup restores what it set, and a failing handler or restore is reported and still ends with the signal", () => {
  const before = listeners();
  let refused = undefined as (Error & { log?: string[] }) | undefined;
  try { open({}, true); } catch (error) { refused = error as Error & { log?: string[] }; }
  assert.deepEqual([refused?.message, refused?.log, listeners()], ["raw mode refused", ["<enter>", "pause", "<leave>", "after"], before]);

  const write = (chunk: string) => { if (chunk === "<leave>") throw new Error("write failed"); };
  const cases: [Partial<CliScreenOptions>, (close: () => void) => void, string[]][] = [
    [{ onStop: () => { throw new Error("stop failed"); } }, close => { deliver("SIGTERM"); close(); }, [...OPENED, "error stop failed", ...RESTORED, "raise SIGTERM"]],
    [{ write }, close => { deliver("SIGTERM"); assert.throws(close, /write failed/); }, ["raw true", "stop", "raw false", "pause", "after", "raise SIGTERM"]],
    [{ write }, () => { deliver("SIGTERM"); deliver("SIGHUP"); }, ["raw true", "stop", "raw false", "pause", "after", "error write failed", "raise SIGHUP"]],
  ];
  for (const [extra, run, expected] of cases) {
    const { log, close, done } = open(extra);
    try {
      run(close);
      assert.deepEqual([log, listeners()], [expected, before]);
    } finally {
      done();
    }
  }
});
