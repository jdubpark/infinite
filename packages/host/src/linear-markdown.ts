export const normalized = (value: string | null) => (value ?? "").replace(/\r\n/g, "\n").trim();

const isAsciiPunct = (c: number) => (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);
const isAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSpace = (c: number) => c === 32 || c === 9;
const isWs = (c: number) => c === 32 || c === 9 || c === 10;

const trimRightSpace = (s: string) => {
  let e = s.length;
  while (e > 0 && isSpace(s.charCodeAt(e - 1))) e--;
  return e === s.length ? s : s.slice(0, e);
};

const trimLeftSpace = (s: string) => {
  let i = 0;
  while (i < s.length && isSpace(s.charCodeAt(i))) i++;
  return i === 0 ? s : s.slice(i);
};

const escapeNul = (s: string) => s.includes("\0") ? s.replace(/\0/g, "\0\0") : s;

const unescapeSafe = (s: string) => {
  if (!s.includes("\\")) return s;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) {
      if (i + 1 < s.length && s.charCodeAt(i + 1) === 0) { out += "\0\0"; i++; continue; }
      const end = s.indexOf("\0", i + 1);
      if (end > i) { out += s.slice(i, end + 1); i = end; continue; }
    }
    if (c === 92 && i + 1 < s.length && isAsciiPunct(s.charCodeAt(i + 1))) { out += s[++i]; continue; }
    out += s[i];
  }
  return out;
};

const isHttpUrl = (s: string) => /^https?:\/\/[^\s<>]+$/i.test(s);

const readAtomEnd = (s: string, at: number) => {
  if (at + 1 < s.length && s.charCodeAt(at + 1) === 0) return at + 1;
  const end = s.indexOf("\0", at + 1);
  return end > at ? end : at;
};

const trimProseChunk = (chunk: string, trimLast: boolean) => {
  if (!chunk.includes("\n")) return trimLast ? trimRightSpace(chunk) : chunk;
  const parts = chunk.split("\n");
  for (let i = 0; i < parts.length; i++) {
    let p = parts[i];
    if (i > 0) p = trimLeftSpace(p);
    if (i < parts.length - 1 || trimLast) p = trimRightSpace(p);
    parts[i] = p;
  }
  return parts.join("\n");
};

const extractCodeSpans = (safe: string, atoms: string[]) => {
  if (!safe.includes("`")) return trimProseChunk(safe, true);
  const runs: { start: number; end: number; len: number }[] = [];
  const byLen = new Map<number, number[]>(), cursors = new Map<number, number>();
  for (let scan = 0; scan < safe.length; ) {
    const pos = safe.indexOf("`", scan);
    if (pos < 0) break;
    let end = pos + 1;
    while (end < safe.length && safe.charCodeAt(end) === 96) end++;
    const len = end - pos, idx = runs.length;
    runs.push({ start: pos, end, len });
    const list = byLen.get(len) ?? [];
    if (!list.length) byLen.set(len, list);
    list.push(idx);
    scan = end;
  }
  const findCloser = (len: number, after: number) => {
    const list = byLen.get(len);
    if (!list) return -1;
    let c = cursors.get(len) ?? 0;
    while (c < list.length && list[c] <= after) c++;
    cursors.set(len, c);
    return c < list.length ? list[c] : -1;
  };
  let out = "", pos = 0;
  for (let r = 0; r < runs.length; ) {
    const run = runs[r];
    if (run.start < pos) { r++; continue; }
    let slashes = 0;
    for (let k = run.start - 1; k >= pos && safe.charCodeAt(k) === 92; k--) slashes++;
    let openStart = run.start, openLen = run.len;
    if ((slashes & 1) === 1) {
      out += trimProseChunk(safe.slice(pos, run.start + 1), false);
      pos = openStart = run.start + 1;
      openLen--;
      if (openLen === 0) { r++; continue; }
    }
    const closer = findCloser(openLen, r);
    if (closer < 0) {
      out += trimProseChunk(safe.slice(pos, run.end), run.end === safe.length);
      pos = run.end;
      r++;
    } else {
      const closeRun = runs[closer];
      const id = atoms.length;
      atoms.push(`\0C\0${safe.slice(openStart, closeRun.end)}\0E\0`);
      out += `${trimProseChunk(safe.slice(pos, openStart), false)}\0A${id}\0`;
      pos = closeRun.end;
      r = closer + 1;
    }
  }
  return pos < safe.length ? out + trimProseChunk(safe.slice(pos), true) : out;
};

type DelimToken = {
  kind: "delim"; ch: string; orig: number; rem: number;
  canOpen: boolean; canClose: boolean; canBoth: boolean;
  pre: string[]; post: string[];
};
type EmToken = { kind: "text"; text: string } | DelimToken;

const neighborKind = (s: string, idx: number, dir: -1 | 1) => {
  if (idx < 0 || idx >= s.length) return 0;
  const c = s.charCodeAt(idx);
  if (c === 0) {
    if (dir < 0 && idx > 0 && s.charCodeAt(idx - 1) === 0) return 2;
    if (dir > 0 && idx + 1 < s.length && s.charCodeAt(idx + 1) === 0) return 2;
    return 2;
  }
  if (isWs(c)) return 0;
  if (isAsciiPunct(c)) return 1;
  return 2;
};

const normalizeEmphasisAndEscapes = (s: string) => {
  const tokens: EmToken[] = [];
  let buf = "";
  const flush = () => { if (buf) { tokens.push({ kind: "text", text: buf }); buf = ""; } };
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) {
      const end = readAtomEnd(s, i);
      buf += s.slice(i, end + 1);
      i = end;
      continue;
    }
    if (c === 92) {
      buf += i + 1 < s.length && isAsciiPunct(s.charCodeAt(i + 1)) ? s[++i] : "\\";
      continue;
    }
    if (c === 42 || c === 95 || c === 126) {
      const ch = s[i];
      let j = i + 1;
      while (j < s.length && s.charCodeAt(j) === c) j++;
      const len = j - i;
      if (c === 126 && len > 2) { buf += s.slice(i, j); i = j - 1; continue; }
      const before = neighborKind(s, i - 1, -1), after = neighborKind(s, j, 1);
      const left = after !== 0 && (after !== 1 || before === 0 || before === 1);
      const right = before !== 0 && (before !== 1 || after === 0 || after === 1);
      const canOpen = c === 95 ? left && (!right || before === 1) : left;
      const canClose = c === 95 ? right && (!left || after === 1) : right;
      if (!canOpen && !canClose) { buf += s.slice(i, j); i = j - 1; continue; }
      flush();
      tokens.push({ kind: "delim", ch, orig: len, rem: len, canOpen, canClose, canBoth: canOpen && canClose, pre: [], post: [] });
      i = j - 1;
      continue;
    }
    buf += s[i];
  }
  flush();
  const stacks: Record<string, number[][]> = { "*": [[], [], []], _: [[], [], []], "~": [[], [], []] };
  const dropAbove = (limit: number) => {
    for (const key of ["*", "_", "~"]) {
      for (const st of stacks[key]) while (st.length > 0 && st.at(-1)! > limit) st.pop();
    }
  };
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok.kind !== "delim") continue;
    const chStacks = stacks[tok.ch];
    while (tok.canClose && tok.rem > 0) {
      let bestMod = -1, bestIdx = -1;
      for (let mod = 0; mod < 3; mod++) {
        const st = chStacks[mod];
        if (!st.length) continue;
        const oIdx = st.at(-1)!;
        const opener = tokens[oIdx] as DelimToken;
        if (tok.ch === "~" && opener.orig !== tok.orig) continue;
        if (tok.ch !== "~" && (opener.canBoth || tok.canBoth) && (opener.orig + tok.orig) % 3 === 0 && (opener.orig % 3 !== 0 || tok.orig % 3 !== 0)) continue;
        if (oIdx > bestIdx) { bestIdx = oIdx; bestMod = mod; }
      }
      if (bestIdx < 0) break;
      const opener = tokens[bestIdx] as DelimToken;
      const use = tok.ch === "~" ? tok.rem : opener.rem >= 2 && tok.rem >= 2 ? 2 : 1;
      opener.rem -= use;
      tok.rem -= use;
      opener.post.push(tok.ch === "~" ? "\0MS\0" : use === 2 ? "\0M2\0" : "\0M1\0");
      tok.pre.push("\0E\0");
      dropAbove(bestIdx);
      if (opener.rem === 0) chStacks[bestMod].pop();
    }
    if (tok.canOpen && tok.rem > 0) chStacks[tok.orig % 3].push(idx);
  }
  let out = "";
  for (const tok of tokens) {
    if (tok.kind === "text") { out += tok.text; continue; }
    for (const tag of tok.pre) out += tag;
    if (tok.rem > 0) out += tok.ch.repeat(tok.rem);
    for (let k = tok.post.length - 1; k >= 0; k--) out += tok.post[k];
  }
  return out;
};

const scanBareUrlEnd = (s: string, start: number) => {
  let j = start, pOpen = 0, pClose = 0, bOpen = 0, bClose = 0;
  while (j < s.length) {
    const c = s.charCodeAt(j);
    if (isWs(c) || c === 60 || c === 62 || c === 0 || c === 92 || c === 34 || c === 39 || c === 96) break;
    if (c === 40) pOpen++; else if (c === 41) pClose++; else if (c === 91) bOpen++; else if (c === 93) bClose++;
    j++;
  }
  let end = j;
  while (end > start) {
    const last = s.charCodeAt(end - 1);
    if (last === 46 || last === 44 || last === 59 || last === 58 || last === 33 || last === 63 || last === 42 || last === 95 || last === 126) { end--; continue; }
    if (last === 41 && pClose > pOpen) { pClose--; end--; continue; }
    if (last === 93 && bClose > bOpen) { bClose--; end--; continue; }
    break;
  }
  return end;
};

const parseLinksAndUrls = (s: string, atoms: string[]) => {
  const hasLink = s.includes("](");
  let matchParen: Int32Array | undefined;
  if (hasLink) {
    matchParen = new Int32Array(s.length).fill(-1);
    const stack: number[] = [];
    for (let k = 0; k < s.length; k++) {
      const c = s.charCodeAt(k);
      if (c === 0) { k = readAtomEnd(s, k); continue; }
      if (c === 92) { k++; continue; }
      if (isWs(c)) { stack.length = 0; continue; }
      if (c === 40) stack.push(k);
      else if (c === 41 && stack.length) matchParen[stack.pop()!] = k;
    }
  }
  const parseLinkAt = (openIdx: number) => {
    let j = openIdx + 1, close = -1;
    while (j < s.length) {
      const k = s.charCodeAt(j);
      if (k === 0) { j = readAtomEnd(s, j) + 1; continue; }
      if (k === 92) { j += 2; continue; }
      if (k === 91) break;
      if (k === 93) { close = j; break; }
      j++;
    }
    if (close < openIdx + 1 || s.charCodeAt(close + 1) !== 40) return undefined;
    let hrefRaw: string | undefined, end = -1;
    if (s.charCodeAt(close + 2) === 60) {
      let p = close + 3;
      while (p < s.length) {
        const k = s.charCodeAt(p);
        if (k === 92) { p += 2; continue; }
        if (k === 60 || k === 62 || k === 10 || k === 0) break;
        p++;
      }
      if (p < s.length && s.charCodeAt(p) === 62 && s.charCodeAt(p + 1) === 41) { hrefRaw = s.slice(close + 3, p); end = p + 1; }
    } else {
      const closeP = matchParen![close + 1];
      if (closeP >= close + 2) { hrefRaw = s.slice(close + 2, closeP); end = closeP; }
    }
    return hrefRaw !== undefined ? { labelRaw: s.slice(openIdx + 1, close), hrefRaw, end } : undefined;
  };
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) {
      const end = readAtomEnd(s, i);
      out += s.slice(i, end + 1);
      i = end;
      continue;
    }
    if (c === 92) {
      if (i + 1 < s.length) { out += s.slice(i, i + 2); i++; } else out += "\\";
      continue;
    }
    if (c === 33 && hasLink && s.charCodeAt(i + 1) === 91) {
      const link = parseLinkAt(i + 1);
      if (link) {
        const id = atoms.length;
        atoms.push(`\0I\0${normalizeEmphasisAndEscapes(link.labelRaw)}\0H\0${unescapeSafe(link.hrefRaw)}\0E\0`);
        out += `\0A${id}\0`;
        i = link.end;
        continue;
      }
      out += "!";
      continue;
    }
    if (c === 91 && hasLink) {
      const link = parseLinkAt(i);
      if (link) {
        const href = unescapeSafe(link.hrefRaw), id = atoms.length;
        if (!link.labelRaw.includes("\0") && isHttpUrl(href) && unescapeSafe(link.labelRaw) === href) {
          atoms.push(`\0U\0${href}\0E\0`);
        } else {
          atoms.push(`\0L\0${normalizeEmphasisAndEscapes(link.labelRaw)}\0H\0${href}\0E\0`);
        }
        out += `\0A${id}\0`;
        i = link.end;
        continue;
      }
      out += "[";
      continue;
    }
    if (c === 60) {
      const head = s.slice(i + 1, i + 9).toLowerCase();
      if (head.startsWith("http://") || head.startsWith("https://")) {
        let j = i + 1;
        while (j < s.length) { const k = s.charCodeAt(j); if (k === 62 || k === 60 || isWs(k) || k === 0) break; j++; }
        if (j < s.length && s.charCodeAt(j) === 62) {
          const id = atoms.length;
          atoms.push(`\0U\0${s.slice(i + 1, j)}\0E\0`);
          out += `\0A${id}\0`;
          i = j;
          continue;
        }
      }
      out += "<";
      continue;
    }
    if ((c === 104 || c === 72) && (i === 0 || (!isAlnum(s.charCodeAt(i - 1)) && s.charCodeAt(i - 1) !== 47 && s.charCodeAt(i - 1) !== 0))) {
      const head = s.slice(i, i + 8).toLowerCase();
      const protoLen = head.startsWith("https://") ? 8 : head.startsWith("http://") ? 7 : 0;
      if (protoLen > 0) {
        const end = scanBareUrlEnd(s, i);
        if (end > i + protoLen) {
          const id = atoms.length;
          atoms.push(`\0U\0${s.slice(i, end)}\0E\0`);
          out += `\0A${id}\0`;
          i = end - 1;
          continue;
        }
      }
    }
    out += s[i];
  }
  return out;
};

const expandAtoms = (s: string, atoms: string[]): string => {
  if (!s.includes("\0")) return s;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) !== 0) { out += s[i]; continue; }
    if (i + 1 < s.length && s.charCodeAt(i + 1) === 0) { out += "\0\0"; i++; continue; }
    if (i + 1 < s.length && s.charCodeAt(i + 1) === 65) {
      const end = s.indexOf("\0", i + 2);
      if (end > i + 2) {
        const id = Number(s.slice(i + 2, end));
        out += expandAtoms(atoms[id], atoms);
        i = end;
        continue;
      }
    }
    out += "\0";
  }
  return out;
};

const normalizeInline = (text: string) => {
  const atoms: string[] = [];
  const safe = escapeNul(text);
  const withCodes = extractCodeSpans(safe, atoms);
  const withLinks = parseLinksAndUrls(withCodes, atoms);
  const withEm = normalizeEmphasisAndEscapes(withLinks);
  return expandAtoms(withEm, atoms);
};

const stripQuotes = (line: string) => {
  let i = 0, depth = 0;
  while (i < line.length) {
    let spaces = 0, j = i;
    while (j < line.length && line.charCodeAt(j) === 32 && spaces < 3) { j++; spaces++; }
    if (j < line.length && line.charCodeAt(j) === 62) {
      depth++; i = j + 1;
      if (i < line.length && line.charCodeAt(i) === 32) i++;
    } else break;
  }
  return { depth, rest: line.slice(i) };
};

const measureIndent = (s: string) => {
  let col = 0, idx = 0;
  while (idx < s.length) {
    const c = s.charCodeAt(idx);
    if (c === 32) { col++; idx++; }
    else if (c === 9) { col += 4 - (col % 4); idx++; }
    else break;
  }
  return { col, idx };
};

const parseFenceOpener = (rest: string, idx: number) => {
  const ch = rest[idx];
  if (ch !== "`" && ch !== "~") return undefined;
  let end = idx + 1;
  while (end < rest.length && rest[end] === ch) end++;
  return end - idx >= 3 && (ch !== "`" || !rest.includes("`", end)) ? { ch, len: end - idx } : undefined;
};

const isFenceCloser = (rest: string, idx: number, ch: string, minLen: number) => {
  if (rest[idx] !== ch) return false;
  let end = idx + 1;
  while (end < rest.length && rest[end] === ch) end++;
  return end - idx >= minLen && trimRightSpace(rest.slice(end)) === "";
};

const isThematicBreak = (tail: string) => {
  const trimmed = trimRightSpace(tail);
  const ch = trimmed[0];
  if (ch !== "-" && ch !== "*" && ch !== "_") return false;
  let count = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i];
    if (c === ch) count++;
    else if (c !== " " && c !== "\t") return false;
  }
  return count >= 3;
};

const parseListMarker = (tail: string, allowInterrupt: boolean) => {
  const ch = tail[0];
  if (!isThematicBreak(tail) && (ch === "-" || ch === "*" || ch === "+") && (tail.length === 1 || isSpace(tail.charCodeAt(1)))) {
    const rest = tail.slice(1);
    const nonEmpty = trimRightSpace(rest) !== "";
    if (!allowInterrupt && !nonEmpty) return undefined;
    return { coreLen: 1, normalizedCore: "-", rest };
  }
  const ordered = /^(\d{1,9})([.)])(?:$|([ \t].*))/.exec(tail);
  if (ordered) {
    const rest = ordered[3] ?? "";
    const nonEmpty = trimRightSpace(rest) !== "";
    if (!allowInterrupt && (ordered[1] !== "1" || !nonEmpty)) return undefined;
    return { coreLen: ordered[1].length + 1, normalizedCore: `${ordered[1]}${ordered[2]}`, rest };
  }
  return undefined;
};

export const markdownNormalized = (value: string | null) => {
  const out: string[] = [], listIndents: number[] = [];
  let activeDepth = 0;
  let fence: { ch: string; len: number; depth: number; maxClose: number } | undefined;
  let para: { depth: number; firstPrefix: string; lines: string[] } | undefined;
  let indented: { depth: number; blanks: string[] } | undefined;
  const qPrefix = (d: number) => "> ".repeat(d);
  const pushBlank = (d: number) => { const b = d > 0 ? ">".repeat(d) : ""; if (out.length > 0 && out.at(-1) !== b) out.push(b); };
  const flushPara = () => {
    if (!para) return;
    const qp = qPrefix(para.depth);
    normalizeInline(para.lines.join("\n")).split("\n").forEach((l, i) => out.push(`${qp}${i === 0 ? para!.firstPrefix : ""}${l}`));
    para = undefined;
  };
  const endIndented = (emitBlank: boolean) => {
    if (!indented) return;
    if (emitBlank && indented.blanks.length) pushBlank(indented.depth);
    indented = undefined;
  };
  for (const line of (value ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const { depth, rest } = stripQuotes(line);
    if (fence) {
      if (depth >= fence.depth) {
        if (depth === fence.depth) {
          const { col, idx } = measureIndent(rest);
          if (col <= fence.maxClose && isFenceCloser(rest, idx, fence.ch, fence.len)) {
            fence = undefined;
            out.push(trimRightSpace(line));
            continue;
          }
        }
        out.push(line);
        continue;
      }
      fence = undefined;
    }
    if (depth !== activeDepth) { flushPara(); endIndented(true); listIndents.length = 0; activeDepth = depth; }
    if (trimRightSpace(rest) === "") { flushPara(); if (indented) indented.blanks.push(line); else pushBlank(depth); continue; }
    const { col, idx } = measureIndent(rest);
    if (indented) {
      if (col >= (listIndents.at(-1) ?? 0) + 4) { out.push(...indented.blanks, line); indented.blanks.length = 0; continue; }
      endIndented(true);
    }
    while (listIndents.length > 0 && listIndents.at(-1)! > col) listIndents.pop();
    const base = listIndents.at(-1) ?? 0;
    if (!para && col >= base + 4) { indented = { depth, blanks: [] }; out.push(line); continue; }
    if (col <= base + 3) {
      const opener = parseFenceOpener(rest, idx);
      if (opener) { flushPara(); fence = { ch: opener.ch, len: opener.len, depth, maxClose: base + 3 }; out.push(trimRightSpace(line)); continue; }
      const tail = rest.slice(idx);
      const firstMarker = parseListMarker(tail, !para);
      if (firstMarker) {
        flushPara();
        let prefix = rest.slice(0, idx), curCol = col, curRest = tail, handled = false;
        while (true) {
          const marker = parseListMarker(curRest, true);
          if (!marker) break;
          const after = measureIndent(marker.rest);
          if (trimRightSpace(marker.rest) === "") {
            curCol += marker.coreLen + 1;
            listIndents.push(curCol);
            out.push(`${qPrefix(depth)}${trimRightSpace(`${prefix}${marker.normalizedCore}`)}`);
            handled = true;
            break;
          }
          if (after.col >= 5) {
            curCol += marker.coreLen + 1;
            listIndents.push(curCol);
            indented = { depth, blanks: [] };
            out.push(`${qPrefix(depth)}${prefix}${marker.normalizedCore}${marker.rest}`);
            handled = true;
            break;
          }
          curCol += marker.coreLen + after.col;
          listIndents.push(curCol);
          prefix += `${marker.normalizedCore}${marker.rest.slice(0, after.idx)}`;
          curRest = marker.rest.slice(after.idx);
          const nestedQuote = stripQuotes(curRest);
          if (nestedQuote.depth > 0) {
            const qIndent = measureIndent(nestedQuote.rest);
            const qOpen = qIndent.col <= 3 ? parseFenceOpener(nestedQuote.rest, qIndent.idx) : undefined;
            if (qOpen) {
              fence = { ch: qOpen.ch, len: qOpen.len, depth: depth + nestedQuote.depth, maxClose: 3 };
              out.push(`${qPrefix(depth)}${prefix}${trimRightSpace(curRest)}`);
              handled = true;
              break;
            }
          }
          const innerOpen = parseFenceOpener(curRest, 0);
          if (innerOpen) {
            fence = { ch: innerOpen.ch, len: innerOpen.len, depth, maxClose: curCol + 3 };
            out.push(`${qPrefix(depth)}${prefix}${trimRightSpace(curRest)}`);
            handled = true;
            break;
          }
          if (/^#{1,6}(?:[ \t]|$)/.test(curRest)) {
            out.push(`${qPrefix(depth)}${prefix}${normalizeInline(curRest)}`);
            handled = true;
            break;
          }
          if (!parseListMarker(curRest, true)) break;
        }
        if (!handled) para = { depth, firstPrefix: prefix, lines: [curRest] };
        continue;
      }
      if (/^#{1,6}(?:[ \t]|$)/.test(tail)) { flushPara(); out.push(`${qPrefix(depth)}${normalizeInline(tail)}`); continue; }
    }
    if (para) para.lines.push(rest);
    else para = { depth, firstPrefix: "", lines: [rest.slice(idx)] };
  }
  flushPara();
  endIndented(false);
  if (!fence) while (out.length > 0 && out.at(-1) === "") out.pop();
  return out.join("\n");
};
