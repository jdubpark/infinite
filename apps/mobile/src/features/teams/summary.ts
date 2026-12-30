import { briefText, type TeamBriefStatus } from "@infinite/attention";

export type BriefRow = { sessionId: string; status: TeamBriefStatus };

export function withAskedBrief(polled: BriefRow[], asked: BriefRow | null, targets: string[]): BriefRow[] {
  const keep = asked && targets.includes(asked.sessionId) && !briefText(polled.find(row => row.sessionId === asked.sessionId)?.status);
  return keep ? [...polled.filter(row => row.sessionId !== asked.sessionId), asked] : polled;
}

export function plainScreen(value: unknown, maxLines = 24): string {
  const raw = String(value ?? "");
  const plain = raw
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
  const lines = plain.split(/\r?\n/);
  while (lines.length && !lines.at(-1)?.trim()) lines.pop();
  return lines.slice(-maxLines).join("\n").trim();
}

export function controlEventText(event: { type?: string; data?: Record<string, unknown> }): string {
  const data = event.data ?? {};
  const label = event.type === "signal" ? String(data.kind ?? "Signal")
    : event.type === "input-result" ? (data.state === "delivered" ? "Input delivered" : "Input")
    : event.type === "lifecycle" ? `${String(data.status ?? "Session updated")}${data.outputTailIncomplete ? " (the recording may be missing the session’s last output)" : ""}`
    : String(event.type ?? "Event");
  const detail = data.message ?? data.text ?? data.error;
  return typeof detail === "string" && detail.trim() ? `${label}: ${detail}` : label;
}

export function relativeAge(iso: string | undefined, now: number): string {
  const time = Date.parse(iso ?? "");
  if (Number.isNaN(time)) return "";
  const minutes = Math.max(0, Math.round((now - time) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} d ago`;
}
