import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

export type CeilingProvider = "claude" | "codex";

export interface CeilingTarget {
  systemPath: string;
  template: string;
}

export const CEILING_TARGETS: Record<CeilingProvider, CeilingTarget> = {
  claude: {
    systemPath: "/etc/claude-code/managed-settings.json",
    template: "deploy/ubuntu/ceilings/managed-settings.json",
  },
  codex: {
    systemPath: "/etc/codex/requirements.toml",
    template: "deploy/ubuntu/ceilings/requirements.toml",
  },
};

export type CeilingFileKind = "file" | "directory" | "symlink" | "other";

export interface CeilingFileStat {
  uid: number;
  mode: number;
  kind: CeilingFileKind;
}

export interface CeilingFs {
  stat(path: string): CeilingFileStat | undefined;
  read(path: string): Uint8Array | undefined;
}

export const nodeCeilingFs: CeilingFs = {
  stat(path) {
    try {
      const info = lstatSync(path);
      const kind: CeilingFileKind = info.isSymbolicLink() ? "symlink" : info.isFile() ? "file" : info.isDirectory() ? "directory" : "other";
      return { uid: info.uid, mode: info.mode & 0o7777, kind };
    } catch {
      return undefined;
    }
  },
  read(path) {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!fstatSync(fd).isFile()) return undefined;
      return readFileSync(fd);
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  },
};

export function shippedCeilingTemplate(provider: CeilingProvider): string {
  return fileURLToPath(new URL(`../../../${CEILING_TARGETS[provider].template}`, import.meta.url));
}

export type CeilingCheck = "present" | "writable" | "hash" | "profile";
export type CeilingStatus = "ok" | "missing" | "writable" | "changed" | "conflict";

export interface CeilingLine {
  provider: CeilingProvider;
  check: CeilingCheck;
  status: CeilingStatus;
  detail: string;
}

export interface CeilingCheckInput {
  provider: CeilingProvider;
  systemPath: string;
  templatePath: string;
  launchArgs: string[];
  fs: CeilingFs;
}

const WRITE_BITS = 0o022;

function octal(mode: number): string {
  return mode.toString(8).padStart(3, "0");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function ancestors(path: string): string[] {
  const out: string[] = [];
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    out.push(dir);
    if (dir === "/" || dir === ".") return out;
  }
}

function replaceable(systemPath: string, installed: CeilingFileStat, fs: CeilingFs): string[] {
  const problems: string[] = [];
  if (installed.kind === "symlink") problems.push(`${systemPath} is a symbolic link; whoever controls its target controls the ceiling`);
  else if (installed.kind !== "file") problems.push(`${systemPath} is not a regular file`);
  if (installed.uid !== 0) problems.push(`${systemPath} is owned by uid ${installed.uid}, not root`);
  if (installed.kind === "file" && installed.mode & WRITE_BITS) problems.push(`${systemPath} is group- or world-writable (${octal(installed.mode)})`);
  for (const dir of ancestors(systemPath)) {
    const info = fs.stat(dir);
    if (!info) { problems.push(`${dir} cannot be inspected`); continue; }
    if (info.kind === "symlink") { problems.push(`${dir} is a symbolic link`); continue; }
    if (info.kind !== "directory") { problems.push(`${dir} is not a directory`); continue; }
    if (info.uid !== 0) problems.push(`${dir} is owned by uid ${info.uid}, not root`);
    if (info.mode & WRITE_BITS) problems.push(`${dir} is group- or world-writable (${octal(info.mode)})`);
  }
  return problems;
}

const TOML_ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\u001b", '"': '"', "\\": "\\" };

function tomlString(value: string): string {
  const unescape = (text: string) =>
    text.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([\s\S]))/g, (whole, short?: string, long?: string, char?: string) => {
      if (short || long) {
        const point = Number.parseInt(short ?? long!, 16);
        return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
      }
      return TOML_ESCAPES[char!] ?? whole;
    });
  for (const [quote, basic] of [['"""', true], ["'''", false], ['"', true], ["'", false]] as const) {
    if (value.length < quote.length * 2 || !value.startsWith(quote) || !value.endsWith(quote)) continue;
    let inner = value.slice(quote.length, value.length - quote.length);
    if (quote.length === 3) inner = inner.replace(/^\r?\n/, "");
    return basic ? unescape(inner) : inner;
  }
  return value;
}

const CODEX_SANDBOX_ALLOWED = new Set(["read-only", "workspace-write"]);
const CODEX_PROFILE_ALLOWED = new Set([":read-only", ":workspace"]);

function configOverride(text: string): { key: string; value: string } | undefined {
  const equals = text.indexOf("=");
  if (equals < 0) return undefined;
  const key = text.slice(0, equals).trim().replace(/^(["'])(.*)\1$/, "$2");
  return { key, value: tomlString(text.slice(equals + 1).trim()) };
}

function claudeHits(args: string[]): string[] {
  const hits: string[] = [];
  args.forEach((arg, index) => {
    if (["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--enable-auto-mode"].includes(arg)) hits.push(arg);
    let mode: string | undefined;
    if (arg === "--permission-mode") mode = args[index + 1];
    else if (arg.startsWith("--permission-mode=")) mode = arg.slice("--permission-mode=".length);
    if (mode === "bypassPermissions" || mode === "auto") hits.push(`--permission-mode ${mode}`);
  });
  return hits;
}

const attachedValue = (arg: string) => arg.slice(arg[2] === "=" ? 3 : 2);

export interface CodexLaunchOption {
  kind: "sandbox" | "config";
  start: number;
  end: number;
  key?: string;
  value?: string;
}

function optionAt(args: readonly string[], index: number, long: string, short: string): { value?: string; end: number } | undefined {
  const arg = args[index];
  if (arg === long || arg === short) return { value: args[index + 1], end: index + (index + 1 < args.length ? 2 : 1) };
  if (arg.startsWith(`${long}=`)) return { value: arg.slice(long.length + 1), end: index + 1 };
  if (arg.startsWith(short) && !arg.startsWith("--")) return { value: attachedValue(arg), end: index + 1 };
  return undefined;
}

export function codexLaunchOptions(args: readonly string[]): CodexLaunchOption[] {
  const options: CodexLaunchOption[] = [];
  for (let index = 0; index < args.length; index++) {
    const sandbox = optionAt(args, index, "--sandbox", "-s");
    if (sandbox) options.push({ kind: "sandbox", start: index, end: sandbox.end, value: sandbox.value });
    const config = optionAt(args, index, "--config", "-c");
    if (config) {
      const parsed = config.value === undefined ? undefined : configOverride(config.value);
      options.push({ kind: "config", start: index, end: config.end, key: parsed?.key, value: parsed?.value });
    }
  }
  return options;
}

function codexHits(args: string[]): string[] {
  const hits: string[] = [];
  const options = codexLaunchOptions(args);
  args.forEach((arg, index) => {
    if (["--dangerously-bypass-approvals-and-sandbox", "--yolo"].includes(arg)) hits.push(arg);
    for (const option of options) {
      if (option.start !== index || option.value === undefined) continue;
      if (option.kind === "sandbox") {
        if (!CODEX_SANDBOX_ALLOWED.has(option.value)) hits.push(`--sandbox ${option.value}`);
      } else if (option.key === "sandbox_mode" || option.key === "default_permissions") {
        const allowed = option.key === "default_permissions" ? CODEX_PROFILE_ALLOWED : CODEX_SANDBOX_ALLOWED;
        if (!allowed.has(option.value)) hits.push(`-c ${option.key}=${JSON.stringify(option.value)}`);
      }
    }
  });
  return hits;
}

export function forbiddenLaunchFlags(provider: CeilingProvider, args: string[]): string[] {
  return [...new Set(provider === "claude" ? claudeHits(args) : codexHits(args))];
}

export function checkCeiling(input: CeilingCheckInput): CeilingLine[] {
  const { provider, systemPath, templatePath, fs } = input;
  const lines: CeilingLine[] = [];
  const line = (check: CeilingCheck, status: CeilingStatus, detail: string) =>
    lines.push({ provider, check, status, detail });

  const installed = fs.stat(systemPath);
  if (!installed) {
    line("present", "missing", `${systemPath} is not installed; run deploy/ubuntu/install-ceilings.sh as root on the host`);
  } else {
    line("present", "ok", systemPath);

    const problems = replaceable(systemPath, installed, fs);
    if (problems.length > 0) line("writable", "writable", problems.join("; "));
    else line("writable", "ok", "a regular root-owned file, not group- or world-writable, under root-owned directories");

    const template = fs.read(templatePath);
    if (problems.length > 0) {
      line("hash", "writable", `not read: ${systemPath} is not in a safe place (see the writable line), so its hash is not computed`);
    } else if (!template) {
      line("hash", "missing", `shipped template not found at ${templatePath}; this release cannot verify the ceiling`);
    } else {
      const expected = sha256(template);
      const bytes = fs.read(systemPath);
      if (!bytes) line("hash", "changed", `${systemPath} could not be read to compare with the shipped template`);
      else {
        const actual = sha256(bytes);
        if (actual === expected) line("hash", "ok", `sha256 ${actual} matches the shipped template`);
        else line("hash", "changed", `sha256 ${actual} differs from the shipped template ${expected}`);
      }
    }
  }

  const forbidden = forbiddenLaunchFlags(provider, input.launchArgs);
  const note = provider === "codex" ? "; a sandbox_mode value is reported unless it reads as exactly read-only or workspace-write, and a default_permissions value unless it is :read-only or :workspace, so a valid but unusual spelling or a custom profile can be a false positive" : "";
  if (forbidden.length > 0)
    line("profile", "conflict", `configured launch profile uses ${forbidden.join(", ")}, which this ceiling forbids${note}`);
  else line("profile", "ok", "no configured launch flag that this ceiling forbids");

  return lines;
}
