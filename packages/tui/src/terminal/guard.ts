export const TERMINAL_SEQUENCES = {
  enterAltScreen: "\x1b[?1049h",
  leaveAltScreen: "\x1b[?1049l",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  kittyKeyboardPush: "\x1b[>1u",
  kittyKeyboardPop: "\x1b[<u",
  modifyOtherKeysEnable: "\x1b[>4;2m",
  modifyOtherKeysDisable: "\x1b[>4;0m",
  bracketedPasteEnable: "\x1b[?2004h",
  bracketedPasteDisable: "\x1b[?2004l",
  sgrMouseEnable: "\x1b[?1000h\x1b[?1002h\x1b[?1006h",
  sgrMouseDisable: "\x1b[?1006l\x1b[?1002l\x1b[?1000l",
  focusReportingEnable: "\x1b[?1004h",
  focusReportingDisable: "\x1b[?1004l",
  resetSgr: "\x1b[0m",
} as const;

export interface TerminalInputStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): void;
  pause?(): void;
  resume?(): void;
}

export interface TerminalOutputStream {
  isTTY?: boolean;
  write(chunk: string): boolean | void;
}

export type TerminalProcessSignal = "SIGINT" | "SIGTERM" | "SIGHUP";
export type TerminalProcessEvent = TerminalProcessSignal | "exit" | "uncaughtException";

export interface TerminalProcessHooks {
  on(event: TerminalProcessEvent, listener: (...args: unknown[]) => void): void;
  off(event: TerminalProcessEvent, listener: (...args: unknown[]) => void): void;
  exit?(code?: number): void;
  listenerCount?(event: TerminalProcessEvent): number;
}

export interface TerminalActiveModes {
  rawMode: boolean;
  altScreen: boolean;
  hideCursor: boolean;
  kittyKeyboard: boolean;
  modifyOtherKeys: boolean;
  bracketedPaste: boolean;
  mouse: boolean;
  focusReporting: boolean;
}

export interface TerminalSessionGuardOptions {
  stdin?: TerminalInputStream;
  stdout?: TerminalOutputStream;
  processHooks?: TerminalProcessHooks;
  altScreen?: boolean;
  hideCursor?: boolean;
  kittyKeyboard?: boolean;
  modifyOtherKeys?: boolean;
  bracketedPaste?: boolean;
  mouse?: boolean;
  focusReporting?: boolean;
  installSignalHandlers?: boolean;
  exitOnSignal?: boolean;
  onSignal?: (signal: TerminalProcessSignal) => void;
  onUncaughtException?: (error: unknown) => void;
  onBeforeSuspend?: () => void;
  onAfterResume?: () => void;
}

const SIGNAL_EXIT_CODES: Record<TerminalProcessSignal, number> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};

function defaultProcessHooks(): TerminalProcessHooks {
  return {
    on(event, listener) {
      process.on(event as NodeJS.Signals, listener as (...args: unknown[]) => void);
    },
    off(event, listener) {
      process.off(event as NodeJS.Signals, listener as (...args: unknown[]) => void);
    },
    exit(code) {
      process.exit(code);
    },
    listenerCount(event) {
      return process.listenerCount(event);
    },
  };
}

function safeWrite(stream: TerminalOutputStream, sequence: string): void {
  if (!sequence) return;
  try {
    stream.write(sequence);
  } catch {
    return;
  }
}

export class TerminalSessionGuard {
  private readonly stdin: TerminalInputStream;
  private readonly stdout: TerminalOutputStream;
  private readonly proc: TerminalProcessHooks;
  private readonly desired: Omit<TerminalActiveModes, "rawMode">;
  private readonly installSignalHandlers: boolean;
  private readonly exitOnSignal: boolean;
  private readonly onSignal?: (signal: TerminalProcessSignal) => void;
  private readonly onUncaughtException?: (error: unknown) => void;
  private readonly onBeforeSuspend?: () => void;
  private readonly onAfterResume?: () => void;

  private isActive = false;
  private isSuspended = false;
  private abortedSuspend = false;
  private suspendDepth = 0;
  private handlersInstalled = false;
  private activeModes: TerminalActiveModes = {
    rawMode: false,
    altScreen: false,
    hideCursor: false,
    kittyKeyboard: false,
    modifyOtherKeys: false,
    bracketedPaste: false,
    mouse: false,
    focusReporting: false,
  };

  private readonly exitListener = (): void => {
    this.leave();
  };

  private readonly sigintListener = (): void => {
    this.handleSignal("SIGINT");
  };

  private readonly sigtermListener = (): void => {
    this.handleSignal("SIGTERM");
  };

  private readonly sighupListener = (): void => {
    this.handleSignal("SIGHUP");
  };

  private readonly uncaughtListener = (error: unknown): void => {
    this.leave();
    if (this.onUncaughtException) {
      this.onUncaughtException(error);
      return;
    }
    const remaining = this.proc.listenerCount?.("uncaughtException") ?? 0;
    if (remaining === 0) {
      this.proc.exit?.(1);
    }
  };

  constructor(options: TerminalSessionGuardOptions = {}) {
    this.stdin = options.stdin ?? process.stdin;
    this.stdout = options.stdout ?? process.stdout;
    this.proc = options.processHooks ?? defaultProcessHooks();
    this.desired = {
      altScreen: options.altScreen ?? true,
      hideCursor: options.hideCursor ?? true,
      kittyKeyboard: options.kittyKeyboard ?? true,
      modifyOtherKeys: options.modifyOtherKeys ?? true,
      bracketedPaste: options.bracketedPaste ?? true,
      mouse: options.mouse ?? true,
      focusReporting: options.focusReporting ?? true,
    };
    this.installSignalHandlers = options.installSignalHandlers ?? true;
    this.exitOnSignal = options.exitOnSignal ?? true;
    this.onSignal = options.onSignal;
    this.onUncaughtException = options.onUncaughtException;
    this.onBeforeSuspend = options.onBeforeSuspend;
    this.onAfterResume = options.onAfterResume;
  }

  get active(): boolean {
    return this.isActive;
  }

  get suspended(): boolean {
    return this.isSuspended;
  }

  get modes(): Readonly<TerminalActiveModes> {
    return { ...this.activeModes };
  }

  enter(): boolean {
    if (this.isActive || !this.stdout.isTTY) {
      return false;
    }
    this.applyModes();
    this.isActive = true;
    if (this.installSignalHandlers) {
      this.attachHandlers();
    }
    return true;
  }

  leave(receipt?: string): boolean {
    const wasActive = this.isActive;
    const hadHandlers = this.handlersInstalled;
    if (this.isSuspended) {
      this.abortedSuspend = true;
    }
    if (hadHandlers) {
      this.detachHandlers();
    }
    if (!wasActive) {
      if (receipt && this.stdout.isTTY) {
        safeWrite(this.stdout, `${receipt}\n`);
      }
      return false;
    }
    this.isActive = false;
    this.restoreModes();
    if (receipt) {
      safeWrite(this.stdout, `${receipt}\n`);
    }
    return true;
  }

  setMouseEnabled(enabled: boolean): void {
    this.desired.mouse = enabled;
    if (!this.isActive || this.isSuspended) {
      return;
    }
    if (enabled && !this.activeModes.mouse) {
      safeWrite(this.stdout, TERMINAL_SEQUENCES.sgrMouseEnable);
      this.activeModes.mouse = true;
    } else if (!enabled && this.activeModes.mouse) {
      safeWrite(this.stdout, TERMINAL_SEQUENCES.sgrMouseDisable);
      this.activeModes.mouse = false;
    }
  }

  async suspendForChild<T>(fn: () => Promise<T> | T): Promise<T> {
    if (!this.isActive && !this.isSuspended) {
      return await fn();
    }
    if (this.suspendDepth > 0) {
      this.suspendDepth += 1;
      try {
        return await fn();
      } finally {
        this.suspendDepth -= 1;
      }
    }
    const shouldResume = this.isActive;
    this.abortedSuspend = false;
    this.suspendDepth = 1;
    this.isSuspended = true;
    this.onBeforeSuspend?.();
    if (shouldResume) {
      this.isActive = false;
      this.restoreModes();
    }
    try {
      return await fn();
    } finally {
      const resumeAllowed = shouldResume && !this.abortedSuspend && Boolean(this.stdout.isTTY);
      this.suspendDepth = 0;
      this.isSuspended = false;
      this.abortedSuspend = false;
      if (resumeAllowed) {
        this.applyModes();
        this.isActive = true;
        if (this.installSignalHandlers && !this.handlersInstalled) {
          this.attachHandlers();
        }
        this.onAfterResume?.();
      }
    }
  }

  private handleSignal(signal: TerminalProcessSignal): void {
    if (this.isSuspended && signal === "SIGINT") {
      return;
    }
    this.leave();
    if (this.onSignal) {
      this.onSignal(signal);
      return;
    }
    if (this.exitOnSignal) {
      const remaining = this.proc.listenerCount?.(signal) ?? 0;
      if (remaining === 0) {
        this.proc.exit?.(SIGNAL_EXIT_CODES[signal]);
      }
    }
  }

  private applyModes(): void {
    const canRaw = Boolean(this.stdin.isTTY) && typeof this.stdin.setRawMode === "function";
    if (canRaw) {
      this.stdin.setRawMode!(true);
      this.activeModes.rawMode = true;
    } else {
      this.activeModes.rawMode = false;
    }

    let sequence = "";
    if (this.desired.altScreen) {
      sequence += TERMINAL_SEQUENCES.enterAltScreen;
      this.activeModes.altScreen = true;
    }
    if (this.desired.hideCursor) {
      sequence += TERMINAL_SEQUENCES.hideCursor;
      this.activeModes.hideCursor = true;
    }
    if (this.desired.kittyKeyboard) {
      sequence += TERMINAL_SEQUENCES.kittyKeyboardPush;
      this.activeModes.kittyKeyboard = true;
    }
    if (this.desired.modifyOtherKeys) {
      sequence += TERMINAL_SEQUENCES.modifyOtherKeysEnable;
      this.activeModes.modifyOtherKeys = true;
    }
    if (this.desired.bracketedPaste) {
      sequence += TERMINAL_SEQUENCES.bracketedPasteEnable;
      this.activeModes.bracketedPaste = true;
    }
    if (this.desired.mouse) {
      sequence += TERMINAL_SEQUENCES.sgrMouseEnable;
      this.activeModes.mouse = true;
    }
    if (this.desired.focusReporting) {
      sequence += TERMINAL_SEQUENCES.focusReportingEnable;
      this.activeModes.focusReporting = true;
    }
    safeWrite(this.stdout, sequence);
  }

  private restoreModes(): void {
    let sequence = "";
    if (this.activeModes.focusReporting) {
      sequence += TERMINAL_SEQUENCES.focusReportingDisable;
      this.activeModes.focusReporting = false;
    }
    if (this.activeModes.mouse) {
      sequence += TERMINAL_SEQUENCES.sgrMouseDisable;
      this.activeModes.mouse = false;
    }
    if (this.activeModes.bracketedPaste) {
      sequence += TERMINAL_SEQUENCES.bracketedPasteDisable;
      this.activeModes.bracketedPaste = false;
    }
    if (this.activeModes.modifyOtherKeys) {
      sequence += TERMINAL_SEQUENCES.modifyOtherKeysDisable;
      this.activeModes.modifyOtherKeys = false;
    }
    if (this.activeModes.kittyKeyboard) {
      sequence += TERMINAL_SEQUENCES.kittyKeyboardPop;
      this.activeModes.kittyKeyboard = false;
    }
    sequence += TERMINAL_SEQUENCES.resetSgr;
    if (this.activeModes.hideCursor) {
      sequence += TERMINAL_SEQUENCES.showCursor;
      this.activeModes.hideCursor = false;
    }
    if (this.activeModes.altScreen) {
      sequence += TERMINAL_SEQUENCES.leaveAltScreen;
      this.activeModes.altScreen = false;
    }
    safeWrite(this.stdout, sequence);

    if (this.activeModes.rawMode) {
      this.activeModes.rawMode = false;
      try {
        this.stdin.setRawMode?.(false);
      } catch {
        return;
      }
    }
  }

  private attachHandlers(): void {
    if (this.handlersInstalled) return;
    this.handlersInstalled = true;
    this.proc.on("exit", this.exitListener);
    this.proc.on("SIGINT", this.sigintListener);
    this.proc.on("SIGTERM", this.sigtermListener);
    this.proc.on("SIGHUP", this.sighupListener);
    this.proc.on("uncaughtException", this.uncaughtListener);
  }

  private detachHandlers(): void {
    if (!this.handlersInstalled) return;
    this.handlersInstalled = false;
    this.proc.off("exit", this.exitListener);
    this.proc.off("SIGINT", this.sigintListener);
    this.proc.off("SIGTERM", this.sigtermListener);
    this.proc.off("SIGHUP", this.sighupListener);
    this.proc.off("uncaughtException", this.uncaughtListener);
  }
}
