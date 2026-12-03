import type { Provider } from "./types.js";
import { cleanLine } from "./prompts.js";

export interface DetectedLimit {
  limit: "usage" | "credits";
  resetsAt?: string;
  message: string;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function hour24(h: string, meridiem: string): number | undefined {
  const n = Number(h);
  if (n < 1 || n > 12) return undefined;
  return (n % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
}

export function parseResetTime(text: string, now: Date): string | undefined {
  const dated = /Try again at\s+([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*([AaPp][Mm])/.exec(text);
  if (dated) {
    const month = MONTHS.indexOf(dated[1].toLowerCase());
    const hour = hour24(dated[4], dated[6]);
    if (month < 0 || hour === undefined) return undefined;
    return new Date(Date.UTC(Number(dated[3]), month, Number(dated[2]), hour, Number(dated[5]))).toISOString();
  }
  const clock = /resets\s+(?:([A-Za-z]{3})[a-z]*\s+)?(\d{1,2}):(\d{2})\s*([AaPp][Mm])/.exec(text);
  if (!clock) return undefined;
  const hour = hour24(clock[2], clock[4]);
  const minute = Number(clock[3]);
  if (hour === undefined || minute > 59) return undefined;
  const at = (dayOffset: number) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + dayOffset, hour, minute));
  if (clock[1]) {
    const day = DAYS.indexOf(clock[1].toLowerCase());
    if (day < 0) return undefined;
    for (let offset = 0; offset <= 7; offset += 1) {
      const candidate = at(offset);
      if (candidate.getUTCDay() === day && candidate.getTime() > now.getTime()) return candidate.toISOString();
    }
    return undefined;
  }
  for (let offset = 0; offset <= 1; offset += 1) {
    const candidate = at(offset);
    if (candidate.getTime() > now.getTime()) return candidate.toISOString();
  }
  return undefined;
}

function antigravityReset(text: string, now: Date): string | undefined {
  const duration = /\b(?:resets in|will reset after|retry in)\s+(?:(\d{1,3})h\s*)?(?:(\d{1,3})m\s*)?(?:(\d{1,3})s)?(?=\W|$)/i.exec(text);
  if (!duration) return parseResetTime(text, now);
  const seconds = Number(duration[1] ?? 0) * 3600 + Number(duration[2] ?? 0) * 60 + Number(duration[3] ?? 0);
  return seconds > 0 ? new Date(now.getTime() + seconds * 1000).toISOString() : undefined;
}

export function detectLimit(lines: string[], provider: Provider, now: Date): DetectedLimit | null {
  const clean = lines.map(cleanLine);
  if (provider === "claude") {
    const line = clean.find((l) => /You['’]ve hit your .* limit/.test(l));
    if (!line) return null;
    return { limit: "usage", resetsAt: parseResetTime(line, now), message: line.slice(0, 300) };
  }
  if (provider === "codex") {
    const last = clean.filter((l) => l !== "").at(-1);
    if (last === undefined || /^[›$%]/.test(last)) return null;
    if (!last.split(/[·|]/).some((segment) => segment.trim().toLowerCase() === "usage limited")) return null;
    const credits = clean.find((l) => /out of credits/i.test(l));
    const reached = clean.find((l) => /usage limit reached/i.test(l));
    const reset = clean.map((l) => parseResetTime(l, now)).filter((t) => t !== undefined).at(-1);
    return {
      limit: credits ? "credits" : "usage",
      resetsAt: reset,
      message: (credits ?? reached ?? "Codex reported a usage limit").slice(0, 300),
    };
  }
  if (provider === "antigravity") {
    const prefix = /^(?:API error \(attempt \d+\):\s*)?(?:RESOURCE_EXHAUSTED(?: \(code 429\))?:\s*)?/i;
    const credits = /^(?:out of|insufficient) (?:AI )?credits\b/i;
    const usage = /^(?:individual quota reached|quota (?:exceeded|exhausted)|you exceeded your current quota|you have exhausted your (?:capacity|quota) on this model|rate[- ]limit (?:exceeded|reached)|(?:HTTP 429 )?too many requests)\b/i;
    for (let index = clean.length - 1; index >= 0; index--) {
      const line = clean[index];
      const reason = line.replace(prefix, "");
      const isCredits = credits.test(reason);
      if (!isCredits && !usage.test(reason)) continue;
      const continuation = clean[index + 1] ?? "";
      const resetsAt = antigravityReset(`${line} ${continuation}`, now);
      return { limit: isCredits ? "credits" : "usage", resetsAt, message: line.slice(0, 300) };
    }
  }
  return null;
}
