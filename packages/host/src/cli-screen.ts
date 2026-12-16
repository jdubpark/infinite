export type CliScreenOptions = {
  write: (chunk: string) => void;
  enter?: string;
  leave?: string;
  onData?: (data: string | Buffer) => void;
  onResize?: () => void;
  onStop: () => void;
  onError: (error: unknown) => void;
  afterRestore?: () => void;
  raise?: (signal: NodeJS.Signals) => void;
};

const CLI_SCREEN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function openCliScreen(options: CliScreenOptions): () => void {
  const undo: (() => void)[] = [];
  let received = undefined as NodeJS.Signals | undefined;
  let restored = false, raised = false;
  const guard = <Args extends unknown[]>(run: (...args: Args) => void) => (...args: Args) => {
    try { run(...args); } catch (error) { options.onError(error); }
  };
  const restore = () => {
    if (restored) return;
    restored = true;
    let failure = undefined as { error: unknown } | undefined;
    for (const step of [...undo.splice(0).reverse(), () => options.afterRestore?.()]) {
      try { step(); } catch (error) { failure ??= { error }; }
    }
    if (failure) throw failure.error;
  };
  const raise = (signal: NodeJS.Signals) => {
    if (raised) return;
    raised = true;
    (options.raise ?? raiseSignal)(signal);
  };
  try {
    for (const signal of CLI_SCREEN_SIGNALS) {
      const deliver = () => {
        if (received === undefined) { received = signal; guard(options.onStop)(); return; }
        guard(restore)();
        raise(signal);
      };
      process.on(signal, deliver);
      undo.push(() => { process.off(signal, deliver); });
    }
    if (options.enter !== undefined) {
      undo.push(() => { options.write(options.leave ?? ""); });
      options.write(options.enter);
    }
    if (options.onResize) {
      const resize = guard(options.onResize);
      process.stdout.on("resize", resize);
      undo.push(() => { process.stdout.off("resize", resize); });
    }
    if (options.onData) {
      const data = guard(options.onData);
      undo.push(() => { process.stdin.pause(); });
      process.stdin.setRawMode(true);
      undo.push(() => { process.stdin.setRawMode(false); });
      process.stdin.setEncoding("utf8");
      process.stdin.resume();
      process.stdin.on("data", data);
      undo.push(() => { process.stdin.off("data", data); });
    }
  } catch (error) {
    try { restore(); } catch {}
    throw error;
  }
  return () => {
    try { restore(); } finally { if (received !== undefined && received !== "SIGINT") raise(received); }
  };
}

export function raiseSignal(signal: NodeJS.Signals): void {
  process.kill(process.pid, signal);
}
