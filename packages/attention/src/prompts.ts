import type { PromptKind, PromptOption, SessionProvider } from "./types.js";
import { roleForLabel } from "./roles.js";
import { accountSettingPrompt } from "./delegation.js";
import { isProgressRow } from "./screen-activity.js";

export interface DetectedPrompt {
  kind: PromptKind;
  title: string;
  detail?: string;
  options: PromptOption[];
  highlighted?: number;
  acceptsText: boolean;
  multiSelect: boolean;
  pinned: boolean;
  commandPanel?: "claude-bash";
  fingerprint: string;
  blockStart: number;
  blockEnd: number;
}

const OPTION = /^([❯›>]\s*)?(\d{1,2})\.\s+(.+?)$/;
const RULE = /^[\s─━═│┃┌┐└┘├┤╭╮╰╯\-_=*·]*$/;
const BOX_TOP = /[╭┌]/;
const PERMISSION = /do you want to (proceed|make this edit|create|run)|would you like to (run|make)|approve network access|needs your approval|permission/i;
const HEADER_TITLE = /^would you like to (run|make) .*\?$/i;
const HEADER_LIMIT = 12;
const CODEX_HEADING = /^(?:would you like to (?:run|send|grant|make)|do you want to approve network access to|codex cannot display this form from)\b/i;
const CODEX_CHOICE = /tell codex what to do differently|^yes, (?:proceed|just this once|grant these permissions)\b|^no, continue without (?:permissions|running it)\b|^(?:decline and continue|cancel this request)\b/i;
const CODEX_FOLD = /\[(?:…|\.\.\.)\s*\d+ lines\]/;
export const PARTIAL_REQUEST = "Part of this request is missing here. Open the terminal to read it.";
const DETAIL_LIMIT = 2000;
const QUESTION_OPTION = /^(chat about this|other|skip|type something|yes,\s*implement this plan|no,\s*stay in plan mode)/i;
const MULTI = /a to select all|n to select none/i;
const YES_NO = /((\[y\/n\]|\(y\/n\))\s*[?:]?|\(yes\/no\)\s*:?|\?\s*\(y\))\s*$/i;
const KEY_HINT = /^(Enter to|Esc to|Press )/i;
const ENTER_CHOOSES = /\benter to (confirm|continue|select)\b/i;
const CODE_MODE_FOOTER = /^(Tellushowitgoeswith\/feedback)?(Entertoconfirm·?Esctostartwithoutit)?$/i;

export function normalisedLines(text?: string): string[] {
  return (text ?? "").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
}

function isCleanBoundaryChar(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x2502 ||
    code === 0x2503
  );
}

export function cleanLine(line: string): string {
  let start = 0;
  let end = line.length;
  while (start < end) {
    const code = line.charCodeAt(start);
    if (isCleanBoundaryChar(code)) {
      start++;
    } else if (code >= 0x80) {
      return line.replace(/^[\s│┃]+|[\s│┃]+$/g, "");
    } else {
      break;
    }
  }
  while (end > start) {
    const code = line.charCodeAt(end - 1);
    if (isCleanBoundaryChar(code)) {
      end--;
    } else if (code >= 0x80) {
      return line.replace(/^[\s│┃]+|[\s│┃]+$/g, "");
    } else {
      break;
    }
  }
  if (start === 0 && end === line.length) return line;
  return line.slice(start, end);
}

function rowsAboveMenu(clean: string[], start: number, top = -1): string[] {
  const above: string[] = [];
  for (let i = start - 1; i > top && above.length < HEADER_LIMIT; i--) {
    if (OPTION.test(clean[i]) || BOX_TOP.test(clean[i])) break;
    if (clean[i] === "" || RULE.test(clean[i])) continue;
    above.unshift(clean[i]);
    if (HEADER_TITLE.test(clean[i])) break;
  }
  return above;
}

function numberedHeader(clean: string[], start: number, top = -1) {
  const above = rowsAboveMenu(clean, start, top);
  const headerTitle = above.findIndex((l) => HEADER_TITLE.test(l));
  const permissionQuestion = findLastIndex(above, (l) => l.endsWith("?") && PERMISSION.test(l));
  const titleIndex = headerTitle >= 0 ? headerTitle : permissionQuestion >= 0 ? permissionQuestion : findLastIndex(above, (l) => l.endsWith("?"));
  const title = titleIndex >= 0 ? above[titleIndex] : above.at(-1) ?? "";
  const detailLines = above.filter((_, i) => i !== titleIndex && above[i] !== title);
  return { title, detailLines };
}

function yesNoHeader(clean: string[], raw: string[], question: number, provider: SessionProvider): string[] {
  let menu = question;
  while (menu > 0 && belongsToOption(clean, raw, menu - 1)) menu--;
  if (menu < question) return [...rowsAboveMenu(clean, menu, provider === "claude" ? claudeDialogTop(raw, clean, menu) : -1),
    ...clean.slice(menu, question).map((row) => row.replace(OPTION, "$2. $3"))];
  const above: string[] = [];
  for (let i = question - 1; i >= 0 && above.length < HEADER_LIMIT; i--) {
    const row = clean[i];
    if (RULE.test(row) || BOX_TOP.test(row) || OPTION.test(row) || KEY_HINT.test(row) || isProgressRow(row, provider)) break;
    above.unshift(row);
  }
  return above;
}

function claudeDialogTop(lines: string[], clean: string[], start: number) {
  let headed = false;
  for (let top = start - 1; top >= 0; top--) {
    if (!RULE.test(clean[top])) headed = true;
    else if (headed && /^─{3,}$/.test(lines[top].trim())) return top;
  }
  return -1;
}

function claudeBashHeader(lines: string[], start: number, top: number) {
  if (top < 0) return;
  const [heading, description, opening, ...body] = lines.slice(top + 1, start);
  while (body.length && !body.at(-1)?.trim()) body.pop();
  const title = body.pop()?.trim();
  while (body.length && !body.at(-1)?.trim()) body.pop();
  const rule = "╌".repeat(lines[top].trim().length);
  const warning = body.at(-1)?.trim() === rule ? undefined : body.pop()?.trim();
  const closing = body.pop()?.trim();
  if (heading?.trim() !== "Bash command" || !description?.trim() || title !== "Do you want to proceed?" ||
      closing !== rule || opening.trim() !== closing ||
      !body.every(line => /^ │(?: |$)/.test(line))) return;
  const command = body.map(line => line.slice(3));
  if (!command.some(line => line.trim())) return;
  return { title, detailLines: [heading.trim(), description.trim(), "", ...command, ...(warning ? ["", warning] : [])] };
}

function withoutBlankEnds(rows: string[]): string[] {
  const first = rows.findIndex((row) => row.trim() !== "");
  return first < 0 ? [] : rows.slice(first, findLastIndex(rows, (row) => row.trim() !== "") + 1);
}

function codexHeader(screen: string[], start: number, options: PromptOption[]) {
  if (!options.some((option) => CODEX_CHOICE.test(option.label))) return;
  const lines = screen.slice(0, start).map((row) => row.trimEnd().replace(/^◦(?= )/, "•"));
  const clean = lines.map(cleanLine);
  const headings = clean.flatMap((line, index) => CODEX_HEADING.test(line) ? [index] : []);
  const heading = headings[0] ?? 0;
  const edge = heading > 0 ? clean[heading - 1] : "";
  const opened = headings.length > 0 && /^(?:[╭┌][─━]*[╮┐])?$/.test(edge) &&
    !lines.slice(0, heading).some((row) => /^\s*[│┃]?\s*\$ /.test(row));
  let last = heading;
  while (last < start - 1 && !/[?.]$/.test(clean[last]) && clean[last + 1] !== "") last++;
  const whole = last - heading < 3 && (last === heading || /[?.]$/.test(clean[last]));
  if (!whole) last = heading;
  const title = opened ? clean.slice(heading, last + 1).join(" ") : "Codex needs your approval";
  const body = opened ? last + 1 : 0;
  const drawn = lines.slice(body, start);
  const boxed = drawn.length > 0 && drawn.every((row) => /^\s*[│┃].*[│┃]\s*$/.test(row));
  const shown = withoutBlankEnds(drawn.map((row) => (boxed ? row.replace(/^\s*[│┃] ?/, "").replace(/[│┃]\s*$/, "") : row).trimEnd()));
  const margin = Math.min(...shown.filter((row) => row !== "").map((row) => row.search(/\S/)));
  const rows = shown.map((row) => row.slice(margin));
  const command = rows.findIndex((row) => row.startsWith("$ "));
  const detail = boundedDetail(rows.filter((row, index) => row !== "" || command >= 0 && index > command));
  const partial = !opened || !whole || headings.length > 1 || rows.slice(-2).some((row) => CODEX_FOLD.test(row)) || rows.join("\n").length > DETAIL_LIMIT;
  return { title, detailLines: withoutBlankEnds(lines), detail: partial ? [PARTIAL_REQUEST, detail].filter(Boolean).join("\n") : detail };
}

export function detectPrompt(lines: string[], provider: SessionProvider): DetectedPrompt | null {
  const clean = lines.map(cleanLine);
  const codeMode = detectCodeModeConfirmation(clean);
  if (codeMode) return codeMode;
  const lastIndex = findLastIndex(clean, (l) => l !== "");
  if (lastIndex >= 0 && YES_NO.test(clean[lastIndex]) && !belongsToOption(clean, lines, lastIndex)) {
    const title = clean[lastIndex], above = yesNoHeader(clean, lines, lastIndex, provider);
    return {
      kind: "yes-no", title, detail: boundedDetail(above), options: [
        { index: 0, label: "Yes", role: "accept" },
        { index: 1, label: "No", role: "reject" },
      ],
      acceptsText: true, multiSelect: false, pinned: true, fingerprint: [title, ...above].join("\n"),
      blockStart: lastIndex, blockEnd: lastIndex,
    };
  }
  const block = lastOptionBlock(clean, lines);
  if (block) {
    const { start, end, options, highlighted } = block;
    const pinned = pinnedAfter(clean, end);
    const top = provider === "claude" ? claudeDialogTop(lines, clean, start) : -1;
    const panel = pinned && options[0].label === "Yes" && options.at(-1)?.label === "No"
      ? claudeBashHeader(lines, start, top) : undefined;
    const codex = provider === "codex" ? codexHeader(lines, start, options) : undefined;
    const { title, detailLines } = codex ?? panel ?? numberedHeader(clean, start, top);
    const detail = codex ? codex.detail : boundedDetail(detailLines);
    const footer = clean.slice(end + 1, end + 3).join(" ");
    const multiSelect = MULTI.test(footer);
    let kind: PromptKind = "menu";
    if (codex || PERMISSION.test(title)) kind = "permission";
    else if (options.some((o) => QUESTION_OPTION.test(o.label))) kind = "question";
    const acceptsText = options.some((o) => o.role === "reject-with-feedback");
    return {
      kind, title, detail, options, highlighted, acceptsText, multiSelect, pinned,
      ...(panel ? { commandPanel: "claude-bash" as const } : {}),
      fingerprint: JSON.stringify([codex ? "codex" : title, detailLines, options.map((o) => o.label)]),
      blockStart: start, blockEnd: end,
    };
  }
  const trust = detectWorkspaceTrust(clean);
  if (trust) return trust;
  return null;
}

const firstTextCol = (line: string) => line.search(/[^\s│┃]/);
const numberCol = (line: string) => line.search(/\d{1,2}\.\s/);

export function showsUnreadQuestion(lines: string[]): boolean {
  const clean = lines.map(cleanLine), last = clean[findLastIndex(clean, (line) => line !== "")] ?? "";
  return clean.some((line) => OPTION.exec(line)?.[1]) || YES_NO.test(last) || ENTER_CHOOSES.test(last);
}

function continuesOption(clean: string[], raw: string[], row: number, column: number): boolean {
  const line = clean[row];
  return line !== "" && !OPTION.test(line) && firstTextCol(raw[row]) > column && !line.endsWith("?") && !MULTI.test(line) && !KEY_HINT.test(line);
}

function belongsToOption(clean: string[], raw: string[], row: number): boolean {
  const top = findLastIndex(clean.slice(0, row + 1), (line) => OPTION.test(line));
  if (top < 0) return false;
  while (row > top && continuesOption(clean, raw, row, numberCol(raw[top]))) row--;
  return row === top;
}

function lastOptionBlock(clean: string[], raw: string[]) {
  let best: { start: number; end: number; options: PromptOption[]; highlighted?: number } | null = null;
  let i = 0;
  while (i < clean.length) {
    const m = OPTION.exec(clean[i]);
    if (!m || Number(m[2]) !== 1) { i++; continue; }
    const options: PromptOption[] = [];
    let highlighted: number | undefined;
    let j = i;
    let expected = 1;
    let optionCol = numberCol(raw[i]);
    while (j < clean.length) {
      const om = OPTION.exec(clean[j]);
      if (om && Number(om[2]) === expected) {
        if (om[1]) highlighted = options.length;
        optionCol = numberCol(raw[j]);
        options.push({ index: options.length, label: om[3].trim(), role: "other" });
        expected++;
        j++;
      } else if (options.length && continuesOption(clean, raw, j, optionCol)) {
        options[options.length - 1].label += " " + clean[j].trim();
        j++;
      } else break;
    }
    if (options.length >= 2 && highlighted !== undefined) {
      for (const o of options) o.role = roleForLabel(o.label);
      best = { start: i, end: j - 1, options, highlighted };
    }
    i = Math.max(j, i + 1);
  }
  return best;
}

function compact(line: string): string {
  return line.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function equalsCompact(line: string, expected: string): boolean {
  let pos = 0;
  for (let i = 0; i < line.length; i++) {
    let code = line.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      code |= 32;
    } else if (!((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39))) {
      continue;
    }
    if (pos >= expected.length || code !== expected.charCodeAt(pos)) return false;
    pos++;
  }
  return pos === expected.length;
}

function boundedDetail(lines: string[]): string | undefined {
  if (!lines.length) return undefined;
  const joined = lines.join("\n");
  return joined.length > DETAIL_LIMIT ? `${joined.slice(0, DETAIL_LIMIT)}… [+${joined.length - DETAIL_LIMIT} chars]` : joined;
}

function pinnedAfter(clean: string[], end: number): boolean {
  for (let i = end + 1; i < clean.length; i++) {
    const line = clean[i];
    if (line !== "" && !RULE.test(line) && (!KEY_HINT.test(line) || YES_NO.test(line))) return false;
  }
  return true;
}

function marked(line: string): boolean {
  return line.includes("❯") || line.includes("›") || line.trimStart().startsWith(">");
}

function compactedOptionAt(clean: string[], start: number, expected: string) {
  let accumulated = "";
  for (let end = start; end < Math.min(clean.length, start + 4); end++) {
    const part = compact(clean[end].replace(/^[❯›>]\s*/, "").trim());
    if (!part || !expected.startsWith(accumulated + part)) return undefined;
    accumulated += part;
    if (accumulated === expected) {
      return { start, end, highlighted: marked(clean[start]) };
    }
  }
  return undefined;
}

function detectCodeModeConfirmation(clean: string[]): DetectedPrompt | null {
  const titleIndex = findLastIndex(clean, (line) => equalsCompact(line, "codemodeexperimental") && accountSettingPrompt({ title: line }));
  if (titleIndex < 0) return null;
  let firstOption: ReturnType<typeof compactedOptionAt>;
  let secondOption: ReturnType<typeof compactedOptionAt>;
  let firstRole: "reject" | "accept" | undefined;
  for (let start = titleIndex + 1; start < clean.length; start++) {
    const noFirst = compactedOptionAt(clean, start, "nostartwithoutit");
    const yesFirst = noFirst ? undefined : compactedOptionAt(clean, start, "yesturnoncodemode");
    const first = noFirst ?? yesFirst;
    if (!first) continue;
    const otherRole = noFirst ? "accept" : "reject";
    const second = compactedOptionAt(clean, first.end + 1, otherRole === "accept" ? "yesturnoncodemode" : "nostartwithoutit");
    if (!second) continue;
    const tail = clean.slice(second.end + 1).filter(line => !RULE.test(line)).join("").replace(/\s+/g, "");
    if (!CODE_MODE_FOOTER.test(tail)) continue;
    firstOption = first;
    secondOption = second;
    firstRole = noFirst ? "reject" : "accept";
    break;
  }
  if (!firstOption || !secondOption || firstOption.highlighted === secondOption.highlighted) return null;
  const end = secondOption.end;
  const options = firstRole === "reject"
    ? [
        { index: 0, label: "No, start without it", role: "reject" as const },
        { index: 1, label: "Yes, turn on Code Mode", role: "accept" as const },
      ]
    : [
        { index: 0, label: "Yes, turn on Code Mode", role: "accept" as const },
        { index: 1, label: "No, start without it", role: "reject" as const },
      ];
  const detailLines = clean.slice(titleIndex + 1, firstOption.start).filter(line => line !== "" && !RULE.test(line));
  const detail = boundedDetail(detailLines);
  return {
    kind: "permission",
    title: clean[titleIndex],
    detail,
    options,
    highlighted: firstOption.highlighted ? 0 : 1,
    acceptsText: false,
    multiSelect: false,
    pinned: true,
    fingerprint: [clean[titleIndex], ...normalisedLines(detail), ...options.map(option => option.label)].join("\n"),
    blockStart: firstOption.start,
    blockEnd: end,
  };
}

function detectWorkspaceTrust(clean: string[]): DetectedPrompt | null {
  let yes = -1;
  let no = -1;
  for (let i = 0; i < clean.length; i++) {
    const line = clean[i];
    if (equalsCompact(line, "yesitrustthisfolder")) yes = i;
    else if (equalsCompact(line, "noexit")) no = i;
  }
  if (yes < 0 || no < 0) return null;
  const question = findLastIndex(clean, (line) => compact(line).includes("isthisaprojectyoucreatedoroneyoutrust"));
  if (question < 0) return null;
  const start = Math.min(yes, no);
  const end = Math.max(yes, no);
  const paths = clean.slice(0, start).filter((line) => line.startsWith("/"));
  const detail = paths.length ? paths.join("\n").slice(0, 2000) : undefined;
  const noFirst = no < yes;
  const options: PromptOption[] = noFirst
    ? [
        { index: 0, label: "No, exit", role: "reject" },
        { index: 1, label: "Yes, I trust this folder", role: "accept" },
      ]
    : [
        { index: 0, label: "Yes, I trust this folder", role: "accept" },
        { index: 1, label: "No, exit", role: "reject" },
      ];
  const highlighted = marked(clean[start]) === marked(clean[end]) ? undefined : marked(clean[start]) ? 0 : 1;
  const title = clean[question];
  return {
    kind: "permission",
    title,
    detail,
    options,
    highlighted,
    acceptsText: false,
    multiSelect: false,
    pinned: pinnedAfter(clean, end),
    fingerprint: JSON.stringify(["workspace-trust", title, paths, options.map((option) => option.label)]),
    blockStart: start,
    blockEnd: end,
  };
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) if (predicate(items[i])) return i;
  return -1;
}

export function isIdleScreen(lines: string[], provider: SessionProvider): boolean {
  const clean = lines.map(cleanLine);
  const lastIndex = findLastIndex(clean, (l) => l !== "" && !RULE.test(l) && !/^\?\s*for shortcuts/i.test(l));
  if (lastIndex < 0) return false;
  const last = clean[lastIndex];
  if (provider === "claude" || provider === "codex") return /^[>›❯]\s*$/.test(last);
  return /^(\S+\s*)?[$%>#]\s*$/.test(last);
}
