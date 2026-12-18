export type MachineResources = {
  cpu?: { usagePercent: number | null; logicalCount?: number };
  memory?: { totalBytes: number; availableBytes: number | null };
  sessions?: { sessionId: string }[];
};
export type ResourcePart = { key: "cpu" | "memory" | "sessions"; text: string; high: boolean };
export type ResourceLine = { parts: ResourcePart[]; spoken: string };

export const RESOURCE_HIGH = 90;

export function memoryPercent(memory: MachineResources["memory"]): number | null {
  if (!memory || memory.availableBytes === null || !(memory.totalBytes > 0)) return null;
  return Math.max(0, Math.min(100, 100 * (1 - memory.availableBytes / memory.totalBytes)));
}

const percent = (value: number | null | undefined) => value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(Math.max(0, Math.min(100, value)));

export function resourceLine(value: MachineResources): ResourceLine {
  const cpu = percent(value.cpu?.usagePercent), memory = percent(memoryPercent(value.memory));
  const sessions = value.sessions?.length;
  const parts: ResourcePart[] = [
    { key: "cpu", text: cpu === null ? "CPU unavailable" : `CPU ${cpu}%`, high: cpu !== null && cpu >= RESOURCE_HIGH },
    { key: "memory", text: memory === null ? "Memory unavailable" : `Memory ${memory}%`, high: memory !== null && memory >= RESOURCE_HIGH },
  ];
  if (sessions !== undefined) parts.push({ key: "sessions", text: `${sessions} ${sessions === 1 ? "session" : "sessions"} running`, high: false });
  const spoken = [
    cpu === null ? "CPU use unavailable" : `CPU ${cpu} percent used`,
    memory === null ? "memory use unavailable" : `memory ${memory} percent used`,
    sessions === undefined ? "" : parts[2]!.text,
  ].filter(Boolean).join(", ");
  return { parts, spoken: `Machine: ${spoken}` };
}
