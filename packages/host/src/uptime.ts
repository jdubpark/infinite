import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { unseal, writeSealed } from "./vault.js";
import type { MachineUptimeView } from "./wave-p1-types.js";

const slotsPerHour = 4;
const slotMs = 60 * 60_000 / slotsPerHour;
const windowSlots = 24 * slotsPerHour;
const maxTimestamp = 8_640_000_000_000_000;
const scope = "uptime";

const uptimeState = z.object({
  firstSlot: z.number().int(),
  lastHeartbeatMs: z.number().min(-maxTimestamp).max(maxTimestamp),
  activeSlots: z.array(z.number().int()).min(1).max(windowSlots),
}).strict().refine(({ firstSlot, lastHeartbeatMs, activeSlots }) => {
  const latestSlot = Math.floor(lastHeartbeatMs / slotMs);
  return activeSlots.includes(latestSlot)
    && new Set(activeSlots).size === activeSlots.length
    && activeSlots.every(slot => slot >= Math.max(firstSlot, latestSlot - windowSlots + 1) && slot <= latestSlot);
});

function heartbeatSlot(nowMs: number): number {
  if (!Number.isFinite(nowMs) || Math.abs(nowMs) > maxTimestamp) throw new RangeError("Invalid uptime timestamp");
  return Math.floor(nowMs / slotMs);
}

export class HostUptimeTracker {
  private readonly file: string;

  constructor(stateDir: string, private readonly key: Buffer) {
    this.file = join(stateDir, "uptime.sealed");
  }

  recordHeartbeat(nowMs = Date.now()): void {
    const slot = heartbeatSlot(nowMs);
    const state = this.read();
    if (!state) {
      writeSealed(this.file, this.key, scope, { firstSlot: slot, lastHeartbeatMs: nowMs, activeSlots: [slot] });
      return;
    }
    if (state.activeSlots.includes(slot)) return;

    const lastHeartbeatMs = Math.max(nowMs, state.lastHeartbeatMs);
    const firstSlot = Math.min(slot, state.firstSlot);
    const windowStart = heartbeatSlot(lastHeartbeatMs) - windowSlots + 1;
    if (slot < windowStart && firstSlot === state.firstSlot) return;
    const activeSlots = [...state.activeSlots, slot].filter(activeSlot => activeSlot >= windowStart);
    writeSealed(this.file, this.key, scope, { firstSlot, lastHeartbeatMs, activeSlots });
  }

  view(environment: "local" | "cloud", nowMs = Date.now()): MachineUptimeView {
    const slot = heartbeatSlot(nowMs);
    const windowStart = slot - windowSlots + 1;
    const state = this.read();
    const observedSlots = state ? Math.max(0, slot - Math.max(windowStart, state.firstSlot) + 1) : 0;
    const activeSlots = state?.activeSlots.filter(activeSlot => activeSlot >= windowStart && activeSlot <= slot).length ?? 0;
    return {
      alwaysOn: environment === "cloud" ? observedSlots - activeSlots < 2 * slotsPerHour : activeSlots >= 22 * slotsPerHour,
      uptimeRatio24h: observedSlots > 0 ? activeSlots / observedSlots : 0,
      observedHours24h: observedSlots / slotsPerHour,
      activeHours24h: activeSlots / slotsPerHour,
      updatedAt: new Date(state?.lastHeartbeatMs ?? nowMs).toISOString(),
    };
  }

  private read(): z.infer<typeof uptimeState> | undefined {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return uptimeState.parse(unseal(this.key, scope, raw));
  }
}
