import {
  Attr,
  CellGrid,
  DEFAULT_COLOR,
  createStyle,
  drawText,
  fillRect,
  graphemeWidth,
  mergeStyle,
  sanitizeHyperlinkUrl,
  segmentGraphemes,
  stringWidth,
  styleEquals,
  type Color,
  type Rect,
  type Style,
} from "./cell.js";
import type { Theme } from "../theme/tokens.js";

export interface StyledSpan {
  readonly text: string;
  readonly style: Style;
  readonly linkUrl?: string;
}

export type StyledLineKind =
  | "paragraph"
  | "heading"
  | "list"
  | "code"
  | "diff-add"
  | "diff-del"
  | "diff-hunk"
  | "diff-meta"
  | "blockquote"
  | "rule"
  | "blank";

export interface StyledLine {
  readonly spans: readonly StyledSpan[];
  readonly kind: StyledLineKind;
  readonly fillBg?: Color;
}

function pushMergedSpan(target: StyledSpan[], span: StyledSpan): void {
  if (span.text.length === 0) return;
  const last = target[target.length - 1];
  if (last && styleEquals(last.style, span.style) && last.linkUrl === span.linkUrl) {
    target[target.length - 1] = {
      text: last.text + span.text,
      style: last.style,
      linkUrl: last.linkUrl,
    };
    return;
  }
  target.push(span);
}

function parseInlineSpans(text: string, baseStyle: Style, theme: Theme): StyledSpan[] {
  const spans: StyledSpan[] = [];
  let i = 0;
  const len = text.length;
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      pushMergedSpan(spans, { text: text.slice(plainStart, end), style: baseStyle });
    }
  };

  while (i < len) {
    const ch = text[i];

    if (ch === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i + 1) {
        flushPlain(i);
        const codeStyle = createStyle({
          fg: theme.colors.codeInk,
          bg: theme.colors.codeSurface,
          attrs: theme.colorEnabled ? baseStyle.attrs : baseStyle.attrs | Attr.Inverse,
        });
        pushMergedSpan(spans, { text: text.slice(i + 1, close), style: codeStyle });
        i = close + 1;
        plainStart = i;
        continue;
      }
    }

    if (ch === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          flushPlain(i);
          const label = text.slice(i + 1, closeBracket);
          const url = sanitizeHyperlinkUrl(text.slice(closeBracket + 2, closeParen));
          const linkStyle = mergeStyle(baseStyle, {
            fg: theme.colors.accent,
            attrs: baseStyle.attrs | Attr.Underline,
          });
          pushMergedSpan(spans, {
            text: label,
            style: linkStyle,
            linkUrl: url.length > 0 ? url : undefined,
          });
          i = closeParen + 1;
          plainStart = i;
          continue;
        }
      }
    }

    if (ch === "*" && text[i + 1] === "*") {
      const close = text.indexOf("**", i + 2);
      if (close > i + 2) {
        flushPlain(i);
        const boldStyle = mergeStyle(baseStyle, { attrs: baseStyle.attrs | Attr.Bold });
        const inner = parseInlineSpans(text.slice(i + 2, close), boldStyle, theme);
        for (const s of inner) pushMergedSpan(spans, s);
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    if (ch === "~" && text[i + 1] === "~") {
      const close = text.indexOf("~~", i + 2);
      if (close > i + 2) {
        flushPlain(i);
        const strikeStyle = mergeStyle(baseStyle, {
          attrs: baseStyle.attrs | Attr.Strikethrough,
        });
        const inner = parseInlineSpans(text.slice(i + 2, close), strikeStyle, theme);
        for (const s of inner) pushMergedSpan(spans, s);
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    if (ch === "*" && text[i + 1] !== "*" && text[i + 1] !== " ") {
      const close = text.indexOf("*", i + 1);
      if (close > i + 1 && text[close - 1] !== " ") {
        flushPlain(i);
        const italicStyle = mergeStyle(baseStyle, { attrs: baseStyle.attrs | Attr.Italic });
        const inner = parseInlineSpans(text.slice(i + 1, close), italicStyle, theme);
        for (const s of inner) pushMergedSpan(spans, s);
        i = close + 1;
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }

  flushPlain(len);
  return spans;
}

interface WordUnit {
  readonly spans: StyledSpan[];
  readonly width: number;
  readonly isSpace: boolean;
}

function tokenizeSpans(spans: readonly StyledSpan[]): WordUnit[] {
  const units: WordUnit[] = [];
  let currentSpans: StyledSpan[] = [];
  let currentWidth = 0;
  let currentSpace: boolean | null = null;

  const flush = () => {
    if (currentSpans.length > 0 && currentSpace !== null) {
      units.push({ spans: currentSpans, width: currentWidth, isSpace: currentSpace });
      currentSpans = [];
      currentWidth = 0;
      currentSpace = null;
    }
  };

  for (const span of spans) {
    const parts = span.text.match(/\s+|\S+/g) ?? [];
    for (const part of parts) {
      const isSpace = /^\s+$/.test(part);
      if (currentSpace !== null && currentSpace !== isSpace) {
        flush();
      }
      currentSpace = isSpace;
      pushMergedSpan(currentSpans, { text: part, style: span.style, linkUrl: span.linkUrl });
      currentWidth += stringWidth(part);
    }
  }
  flush();
  return units;
}

function wrapStyledSpans(
  spans: readonly StyledSpan[],
  maxWidth: number,
  kind: StyledLineKind,
  firstPrefix: readonly StyledSpan[] = [],
  contPrefix: readonly StyledSpan[] = [],
  fillBg?: Color,
): StyledLine[] {
  const budget = Math.max(1, Math.trunc(maxWidth));
  const lines: StyledLine[] = [];
  let activePrefix = firstPrefix;
  let lineSpans: StyledSpan[] = [];
  let lineWidth = 0;

  const startLine = (prefix: readonly StyledSpan[]) => {
    lineSpans = [];
    lineWidth = 0;
    for (const p of prefix) {
      const pw = stringWidth(p.text);
      if (lineWidth + pw <= budget) {
        pushMergedSpan(lineSpans, p);
        lineWidth += pw;
      }
    }
  };

  const commitLine = () => {
    lines.push({ spans: lineSpans, kind, fillBg });
    activePrefix = contPrefix;
    startLine(activePrefix);
  };

  startLine(activePrefix);
  const units = tokenizeSpans(spans);

  if (units.length === 0) {
    lines.push({ spans: lineSpans, kind, fillBg });
    return lines;
  }

  for (const unit of units) {
    const prefixW = activePrefix.reduce((acc, s) => acc + stringWidth(s.text), 0);
    const atLineStart = lineWidth <= prefixW;

    if (unit.isSpace) {
      if (atLineStart) continue;
      if (lineWidth + unit.width <= budget) {
        for (const s of unit.spans) pushMergedSpan(lineSpans, s);
        lineWidth += unit.width;
      } else {
        commitLine();
      }
      continue;
    }

    if (!atLineStart && lineWidth + unit.width > budget) {
      commitLine();
    }

    if (lineWidth + unit.width <= budget) {
      for (const s of unit.spans) pushMergedSpan(lineSpans, s);
      lineWidth += unit.width;
      continue;
    }

    for (const s of unit.spans) {
      for (const g of segmentGraphemes(s.text)) {
        const gw = graphemeWidth(g);
        const curPrefixW = activePrefix.reduce((acc, p) => acc + stringWidth(p.text), 0);
        if (lineWidth > curPrefixW && lineWidth + gw > budget) {
          commitLine();
        }
        if (gw > budget && lineWidth === 0) {
          pushMergedSpan(lineSpans, { text: g, style: s.style, linkUrl: s.linkUrl });
          commitLine();
          continue;
        }
        pushMergedSpan(lineSpans, { text: g, style: s.style, linkUrl: s.linkUrl });
        lineWidth += gw;
      }
    }
  }

  lines.push({ spans: lineSpans, kind, fillBg });
  return lines;
}

function wrapLiteralLine(
  text: string,
  maxWidth: number,
  style: Style,
  kind: StyledLineKind,
  fillBg?: Color,
): StyledLine[] {
  const budget = Math.max(1, Math.trunc(maxWidth));
  if (text.length === 0) {
    return [{ spans: [], kind, fillBg }];
  }
  const lines: StyledLine[] = [];
  let buf = "";
  let w = 0;

  for (const g of segmentGraphemes(text)) {
    const gw = graphemeWidth(g);
    if (w > 0 && w + gw > budget) {
      lines.push({ spans: [{ text: buf, style }], kind, fillBg });
      buf = "";
      w = 0;
    }
    if (gw > budget && w === 0) {
      lines.push({ spans: [{ text: g, style }], kind, fillBg });
      continue;
    }
    buf += g;
    w += gw;
  }

  lines.push({ spans: [{ text: buf, style }], kind, fillBg });
  return lines;
}

function renderDiffLine(rawLine: string, width: number, theme: Theme): StyledLine[] {
  if (rawLine.startsWith("@@")) {
    return wrapLiteralLine(
      rawLine,
      width,
      theme.styles.diffHunk,
      "diff-hunk",
      theme.colors.diffHunkBg,
    );
  }
  if (
    rawLine.startsWith("diff --git ") ||
    rawLine.startsWith("index ") ||
    rawLine.startsWith("--- ") ||
    rawLine.startsWith("+++ ")
  ) {
    const metaStyle = mergeStyle(theme.styles.muted, {
      bg: theme.colors.codeSurface,
      attrs: theme.styles.muted.attrs | Attr.Bold,
    });
    return wrapLiteralLine(rawLine, width, metaStyle, "diff-meta", theme.colors.codeSurface);
  }
  if (rawLine.startsWith("+")) {
    return wrapLiteralLine(
      rawLine,
      width,
      theme.styles.diffAdd,
      "diff-add",
      theme.colors.diffAddBg,
    );
  }
  if (rawLine.startsWith("-")) {
    return wrapLiteralLine(
      rawLine,
      width,
      theme.styles.diffDel,
      "diff-del",
      theme.colors.diffDelBg,
    );
  }
  return wrapLiteralLine(rawLine, width, theme.styles.code, "code", theme.colors.codeSurface);
}

function isRawDiffStart(line: string, nextLine: string | undefined): boolean {
  if (line.startsWith("diff --git ")) return true;
  if (/^@@\s+-\d+/.test(line)) return true;
  if (line.startsWith("--- ") && nextLine !== undefined && nextLine.startsWith("+++ ")) return true;
  return false;
}

function isRawDiffContinuation(line: string): boolean {
  if (line.length === 0) return false;
  return (
    line.startsWith("+") ||
    line.startsWith("-") ||
    line.startsWith(" ") ||
    line.startsWith("@@") ||
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("\\ No newline")
  );
}

export function renderMarkdown(md: string, width: number, theme: Theme): StyledLine[] {
  const safeWidth = Math.max(1, Math.trunc(width));
  const rawLines = md.replace(/\r\n/g, "\n").split("\n");
  const out: StyledLine[] = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLang = "";
  let inRawDiff = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];

    if (inFence) {
      const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar) {
        inFence = false;
        fenceChar = "";
        fenceLang = "";
        continue;
      }
      if (fenceLang === "diff" || fenceLang === "patch") {
        out.push(...renderDiffLine(line, safeWidth, theme));
      } else {
        out.push(
          ...wrapLiteralLine(line, safeWidth, theme.styles.code, "code", theme.colors.codeSurface),
        );
      }
      continue;
    }

    const fenceOpen = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (fenceOpen) {
      inRawDiff = false;
      inFence = true;
      fenceChar = fenceOpen[1][0];
      fenceLang = fenceOpen[2].toLowerCase();
      if (fenceLang.length > 0) {
        const label = `─ ${fenceLang} ─`;
        out.push(
          ...wrapLiteralLine(
            label,
            safeWidth,
            mergeStyle(theme.styles.muted, { bg: theme.colors.codeSurface }),
            "code",
            theme.colors.codeSurface,
          ),
        );
      }
      continue;
    }

    if (line.trim().length === 0) {
      inRawDiff = false;
      out.push({ spans: [], kind: "blank" });
      continue;
    }

    if (inRawDiff) {
      if (isRawDiffContinuation(line)) {
        out.push(...renderDiffLine(line, safeWidth, theme));
        continue;
      }
      inRawDiff = false;
    }

    if (isRawDiffStart(line, rawLines[i + 1])) {
      inRawDiff = true;
      out.push(...renderDiffLine(line, safeWidth, theme));
      continue;
    }

    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
      out.push({
        spans: [{ text: "─".repeat(safeWidth), style: theme.styles.rule }],
        kind: "rule",
      });
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingStyle = createStyle({
        fg: level <= 2 ? theme.colors.accent : theme.colors.ink,
        bg: theme.colors.canvas,
        attrs: level === 1 ? Attr.Bold | Attr.Underline : Attr.Bold,
      });
      const spans = parseInlineSpans(headingMatch[2].trim(), headingStyle, theme);
      out.push(...wrapStyledSpans(spans, safeWidth, "heading"));
      continue;
    }

    const quoteMatch = /^>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      const quoteStyle = mergeStyle(theme.styles.muted, {
        attrs: theme.styles.muted.attrs | Attr.Italic,
      });
      const bar: StyledSpan[] = [{ text: "│ ", style: theme.styles.rule }];
      const spans = parseInlineSpans(quoteMatch[1], quoteStyle, theme);
      out.push(...wrapStyledSpans(spans, safeWidth, "blockquote", bar, bar));
      continue;
    }

    const ulMatch = /^(\s*)([-*+])\s+(.+)$/.exec(line);
    if (ulMatch) {
      const indent = " ".repeat(Math.min(Math.floor(safeWidth / 3), ulMatch[1].length));
      const bullet = theme.colorEnabled ? "•" : "-";
      const markerText = `${indent}${bullet} `;
      const contText = " ".repeat(stringWidth(markerText));
      const spans = parseInlineSpans(ulMatch[3], theme.styles.base, theme);
      out.push(
        ...wrapStyledSpans(
          spans,
          safeWidth,
          "list",
          [{ text: markerText, style: theme.styles.accent }],
          [{ text: contText, style: theme.styles.base }],
        ),
      );
      continue;
    }

    const olMatch = /^(\s*)(\d+\.)\s+(.+)$/.exec(line);
    if (olMatch) {
      const indent = " ".repeat(Math.min(Math.floor(safeWidth / 3), olMatch[1].length));
      const markerText = `${indent}${olMatch[2]} `;
      const contText = " ".repeat(stringWidth(markerText));
      const spans = parseInlineSpans(olMatch[3], theme.styles.base, theme);
      out.push(
        ...wrapStyledSpans(
          spans,
          safeWidth,
          "list",
          [{ text: markerText, style: theme.styles.accent }],
          [{ text: contText, style: theme.styles.base }],
        ),
      );
      continue;
    }

    const spans = parseInlineSpans(line, theme.styles.base, theme);
    out.push(...wrapStyledSpans(spans, safeWidth, "paragraph"));
  }

  return out;
}

export function drawStyledLines(
  grid: CellGrid,
  rect: Rect,
  lines: readonly StyledLine[],
  scrollOffset = 0,
): void {
  const start = Math.max(0, Math.trunc(scrollOffset));
  const maxRows = Math.max(0, Math.trunc(rect.height));
  const maxCols = Math.max(0, Math.trunc(rect.width));
  if (maxRows === 0 || maxCols === 0) return;

  for (let row = 0; row < maxRows; row += 1) {
    const line = lines[start + row];
    if (!line) break;
    const y = rect.y + row;
    if (y < 0 || y >= grid.height) continue;

    if (line.fillBg) {
      fillRect(
        grid,
        { x: rect.x, y, width: maxCols, height: 1 },
        createStyle({ fg: DEFAULT_COLOR, bg: line.fillBg, attrs: Attr.None }),
      );
    }

    let cursorX = rect.x;
    const rightEdge = rect.x + maxCols;
    for (const span of line.spans) {
      if (cursorX >= rightEdge) break;
      const remaining = rightEdge - cursorX;
      const linkId = span.linkUrl ? grid.registerLink(span.linkUrl) : span.style.linkId ?? 0;
      const style = linkId === (span.style.linkId ?? 0)
        ? span.style
        : mergeStyle(span.style, { linkId });
      const written = drawText(grid, cursorX, y, span.text, style, remaining);
      cursorX += written;
    }
  }
}
