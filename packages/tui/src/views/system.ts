import {
  Attr,
  CellGrid,
  drawText,
  fillRect,
  mergeStyle,
  type Rect,
} from "../render/cell.js";
import type { StyledLine } from "../render/markdown.js";
import type { ResourcesSnapshot, SystemSubTab } from "../state/types.js";
import {
  applyStaleDim,
  clipSingleLine,
  drawDetailNotice,
  drawScrollablePane,
  drawScrolledPane,
  drawSubTabBar,
  formatBalance,
  formatBytes,
  formatClock,
  formatCompactCount,
  formatHonestMoney,
  formatMeasuredSpend,
  formatPercent,
  formatStatusBadge,
  formatUsdAmount,
  haltProblems,
  makeSpanLine,
  makeTextLine,
  pendingText,
  renderProgressBar,
  renderSparkline,
  sanitizeControlChars,
  type InspectorRenderContext,
  type SubTabItem,
  type SystemFuseScopeView,
  type SystemPermissionLogEntryView,
  type SystemResourcesData,
  type SystemResourceSessionRow,
  type SystemResourceVolumeView,
  type ThemeTokens,
} from "./inspector-helpers.js";

const SYSTEM_SUB_TABS: readonly SubTabItem[] = [
  { id: "resources", key: "r", label: "Resources", shortLabel: "Res" },
  { id: "usage", key: "u", label: "Usage & Cost", shortLabel: "Use" },
  { id: "fuse", key: "f", label: "Fuse & Halt", shortLabel: "Fuse" },
  { id: "permissions", key: "p", label: "Permissions", shortLabel: "Perm" },
  { id: "understanding", key: "k", label: "Understanding", shortLabel: "Und" },
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeResourcesFromSnapshot(snap: ResourcesSnapshot | null): SystemResourcesData | null {
  if (!snap) return null;
  const raw = asRecord(snap.raw);
  const cpuRaw = asRecord(raw?.cpu);
  const memRaw = asRecord(raw?.memory);
  const swapRaw = asRecord(raw?.swap);
  const netRaw = asRecord(raw?.network);

  const memoryTotal = asNullableNumber(memRaw?.totalBytes) ?? asNullableNumber(snap.memoryTotalBytes);
  const memoryAvail =
    asNullableNumber(memRaw?.availableBytes) ??
    (memoryTotal !== null && snap.memoryUsedBytes !== undefined
      ? Math.max(0, memoryTotal - snap.memoryUsedBytes)
      : null);

  const volumes: SystemResourceVolumeView[] = [];
  if (Array.isArray(raw?.volumes)) {
    for (const item of raw.volumes) {
      const v = asRecord(item);
      if (!v) continue;
      volumes.push({
        label: sanitizeControlChars(v.label || "volume"),
        path: typeof v.path === "string" ? v.path : undefined,
        totalBytes: asNullableNumber(v.totalBytes),
        availableBytes: asNullableNumber(v.availableBytes),
        totalInodes: asNullableNumber(v.totalInodes),
        availableInodes: asNullableNumber(v.availableInodes),
        fullness: asNullableNumber(v.fullness),
      });
    }
  }

  const sessions: SystemResourceSessionRow[] = [];
  if (Array.isArray(raw?.sessions)) {
    for (const item of raw.sessions) {
      const s = asRecord(item);
      if (!s) continue;
      sessions.push({
        sessionId: sanitizeControlChars(s.sessionId || "unknown"),
        pid: asNullableNumber(s.pid),
        cpuPercent: asNullableNumber(s.cpuPercent),
        rssBytes: asNullableNumber(s.rssBytes),
      });
    }
  }

  return {
    capturedAt: snap.capturedAt,
    uptimeSeconds: asNullableNumber(raw?.uptimeSeconds) ?? undefined,
    cpuPercent: asNullableNumber(cpuRaw?.usagePercent) ?? asNullableNumber(snap.cpuPercent),
    logicalCpus: asNullableNumber(cpuRaw?.logicalCount) ?? undefined,
    loadAverage: Array.isArray(cpuRaw?.loadAverage)
      ? cpuRaw.loadAverage.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
      : null,
    memoryTotalBytes: memoryTotal,
    memoryAvailableBytes: memoryAvail,
    swapTotalBytes: asNullableNumber(swapRaw?.totalBytes),
    swapUsedBytes: asNullableNumber(swapRaw?.usedBytes),
    netRxBytesPerSec: asNullableNumber(netRaw?.receiveBytesPerSecond),
    netTxBytesPerSec: asNullableNumber(netRaw?.sendBytesPerSecond),
    volumes,
    sessions,
  };
}

export function volumeScarcerDimension(volume: SystemResourceVolumeView): {
  readonly fullness: number | null;
  readonly scarcer: "bytes" | "inodes" | null;
} {
  if (
    volume.totalBytes === null ||
    volume.availableBytes === null ||
    volume.totalInodes === null ||
    volume.availableInodes === null
  ) {
    return { fullness: volume.fullness, scarcer: null };
  }
  const bytesFull = volume.totalBytes > 0 ? Math.max(0, Math.min(1, 1 - volume.availableBytes / volume.totalBytes)) : 0;
  const inodesFull =
    volume.totalInodes > 0 ? Math.max(0, Math.min(1, 1 - volume.availableInodes / volume.totalInodes)) : 0;
  const scarcer = inodesFull >= bytesFull ? "inodes" : "bytes";
  const fullness = volume.fullness ?? Math.max(bytesFull, inodesFull);
  return { fullness, scarcer };
}

function renderResourcesTab(
  grid: CellGrid,
  rect: Rect,
  ctx: InspectorRenderContext,
): void {
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);
  const data =
    ctx.inspectorData?.system?.resources ??
    normalizeResourcesFromSnapshot(ctx.state.system.resources);
  const lines: StyledLine[] = [];

  if (!data) {
    lines.push(makeTextLine("Waiting for host resource sample (/api/resources)...", theme.styles.muted));
    drawScrollablePane(
      grid,
      { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
      lines,
      0,
      theme,
    );
    return;
  }

  const sparkW = Math.min(16, Math.max(6, Math.floor(innerW / 5)));
  const captured = data.capturedAt ? `captured ${formatClock(data.capturedAt)}` : "live";
  const uptime =
    data.uptimeSeconds !== undefined ? ` · uptime ${(data.uptimeSeconds / 3600).toFixed(1)}h` : "";
  lines.push(
    makeTextLine(clipSingleLine(`HOST TELEMETRY · ${captured}${uptime}`, innerW), theme.styles.heading, "heading"),
  );

  const cpuSpark = renderSparkline(
    data.cpuHistory ?? (data.cpuPercent != null ? [data.cpuPercent] : []),
    sparkW,
  );
  const loadText = data.loadAverage?.length
    ? ` · load ${data.loadAverage.map(n => n.toFixed(2)).join("/")}`
    : "";
  const coresText = data.logicalCpus !== undefined ? ` (${data.logicalCpus}c)` : "";
  lines.push(
    makeSpanLine([
      { text: "  CPU   ", style: theme.styles.muted },
      { text: formatPercent(data.cpuPercent).padEnd(7), style: theme.styles.working },
      { text: `${cpuSpark} `, style: theme.styles.accent },
      { text: clipSingleLine(`${coresText}${loadText}`, Math.max(4, innerW - sparkW - 18)), style: theme.styles.muted },
    ]),
  );

  const memUsed =
    data.memoryTotalBytes !== null &&
    data.memoryTotalBytes !== undefined &&
    data.memoryAvailableBytes !== null &&
    data.memoryAvailableBytes !== undefined
      ? Math.max(0, data.memoryTotalBytes - data.memoryAvailableBytes)
      : null;
  const memPct =
    memUsed !== null && data.memoryTotalBytes && data.memoryTotalBytes > 0
      ? (memUsed / data.memoryTotalBytes) * 100
      : null;
  const memSpark = renderSparkline(data.memoryHistory ?? (memPct != null ? [memPct] : []), sparkW);
  lines.push(
    makeSpanLine([
      { text: "  MEM   ", style: theme.styles.muted },
      { text: formatPercent(memPct).padEnd(7), style: theme.styles.base },
      { text: `${memSpark} `, style: theme.styles.inReview },
      {
        text: clipSingleLine(
          `${formatBytes(memUsed)} / ${formatBytes(data.memoryTotalBytes)}`,
          Math.max(4, innerW - sparkW - 18),
        ),
        style: theme.styles.muted,
      },
    ]),
  );

  const swapPct =
    data.swapUsedBytes != null && data.swapTotalBytes && data.swapTotalBytes > 0
      ? (data.swapUsedBytes / data.swapTotalBytes) * 100
      : null;
  const swapSpark = renderSparkline(data.swapHistory ?? (swapPct != null ? [swapPct] : []), sparkW);
  lines.push(
    makeSpanLine([
      { text: "  SWAP  ", style: theme.styles.muted },
      { text: formatPercent(swapPct).padEnd(7), style: theme.styles.base },
      { text: `${swapSpark} `, style: theme.styles.muted },
      {
        text: clipSingleLine(
          `${formatBytes(data.swapUsedBytes)} / ${formatBytes(data.swapTotalBytes)}`,
          Math.max(4, innerW - sparkW - 18),
        ),
        style: theme.styles.muted,
      },
    ]),
  );

  const netSpark = renderSparkline(
    data.netHistory ??
      (data.netRxBytesPerSec != null || data.netTxBytesPerSec != null
        ? [(data.netRxBytesPerSec ?? 0) + (data.netTxBytesPerSec ?? 0)]
        : []),
    sparkW,
  );
  lines.push(
    makeSpanLine([
      { text: "  NET   ", style: theme.styles.muted },
      { text: `${netSpark} `, style: theme.styles.accent },
      {
        text: clipSingleLine(
          `rx ${formatBytes(data.netRxBytesPerSec)}/s · tx ${formatBytes(data.netTxBytesPerSec)}/s`,
          Math.max(4, innerW - sparkW - 10),
        ),
        style: theme.styles.muted,
      },
    ]),
  );

  lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(makeTextLine("STORAGE VOLUMES (scarcer dimension marked)", theme.styles.heading, "heading"));
  const volumes = data.volumes ?? [];
  if (volumes.length === 0) {
    lines.push(makeTextLine("  No volume metrics reported.", theme.styles.muted));
  } else {
    const barW = Math.min(18, Math.max(8, Math.floor(innerW / 4)));
    for (const vol of volumes) {
      const { fullness, scarcer } = volumeScarcerDimension(vol);
      if (fullness === null || scarcer === null) {
        lines.push(
          makeTextLine(`  ${sanitizeControlChars(vol.label).padEnd(11)} unavailable`, theme.styles.muted),
        );
        continue;
      }
      const pct = Math.round(fullness * 100);
      const bar = renderProgressBar(fullness, barW);
      const barStyle =
        pct >= 90 ? theme.styles.fault : pct >= 75 ? theme.styles.needsYou : theme.styles.working;
      const detail = `${pct}% (${scarcer}) · ${formatBytes(vol.availableBytes)} free · ${formatCompactCount(vol.availableInodes)} inodes`;
      lines.push(
        makeSpanLine([
          { text: `  ${sanitizeControlChars(vol.label).padEnd(11)} `, style: theme.styles.base },
          { text: bar, style: barStyle },
          { text: ` ${clipSingleLine(detail, Math.max(4, innerW - barW - 16))}`, style: theme.styles.muted },
        ]),
      );
    }
  }

  lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(makeTextLine("PER-SESSION PROCESSES", theme.styles.heading, "heading"));
  const sessions = data.sessions ?? [];
  if (sessions.length === 0) {
    lines.push(makeTextLine("  No active session processes sampled.", theme.styles.muted));
  } else {
    lines.push(
      makeTextLine(
        clipSingleLine("  SESSION     PID        CPU      RSS", innerW),
        theme.styles.muted,
      ),
    );
    for (const row of sessions) {
      const id = sanitizeControlChars(row.sessionId).slice(0, 10).padEnd(11);
      const pid = (row.pid !== null ? String(row.pid) : "—").padEnd(10);
      const cpu = formatPercent(row.cpuPercent).padEnd(8);
      const rss = formatBytes(row.rssBytes);
      lines.push(makeTextLine(clipSingleLine(`  ${id} ${pid} ${cpu} ${rss}`, innerW), theme.styles.base));
    }
  }

  if (data.unavailable && data.unavailable.length > 0) {
    lines.push(makeTextLine("", theme.styles.base, "blank"));
    for (const u of data.unavailable.slice(0, 4)) {
      lines.push(
        makeTextLine(
          clipSingleLine(`  Unavailable ${u.field}: ${u.reason}`, innerW),
          theme.styles.muted,
        ),
      );
    }
  }

  drawScrolledPane(grid, { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height }, lines, ctx);
}

function renderUsageTab(
  grid: CellGrid,
  rect: Rect,
  ctx: InspectorRenderContext,
): void {
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);
  const data = ctx.inspectorData?.system?.usage;
  const lines: StyledLine[] = [];

  if (!data) {
    lines.push(makeTextLine(pendingText(ctx), theme.styles.muted));
    drawScrollablePane(
      grid,
      { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
      lines,
      0,
      theme,
    );
    return;
  }

  lines.push(makeTextLine("MONTH TOTALS & HONEST COST", theme.styles.heading, "heading"));
  const monthText = formatMeasuredSpend({ ...data.monthSpent, unmeasured: data.unmeasuredSessions, partial: data.partialSessions }, "session");
  const prevText = formatHonestMoney(data.previousSpent);
  const plansText = data.plansUsd !== undefined ? `$${formatUsdAmount(data.plansUsd)}` : "—";
  lines.push(
    makeSpanLine([
      { text: "  Month ", style: theme.styles.muted },
      { text: monthText, style: mergeStyle(theme.styles.base, { attrs: Attr.Bold }) },
      { text: ` · previous ${prevText} · plans ${plansText}`, style: theme.styles.muted },
    ]),
  );

  const accounts = data.accounts ?? [];
  if (accounts.length > 0) {
    lines.push(makeTextLine("", theme.styles.base, "blank"));
    lines.push(makeTextLine(`ACCOUNTS & BALANCES (${accounts.length})`, theme.styles.heading, "heading"));
    for (const acct of accounts) {
      const spend =
        acct.kind === "subscription"
          ? acct.planUsd === undefined ? "plan price unknown" : `plan $${formatUsdAmount(acct.planUsd)}`
          : formatHonestMoney(acct.month);
      const bal = formatBalance(acct.balance);
      lines.push(
        makeTextLine(
          clipSingleLine(`  ${sanitizeControlChars(acct.id)} · ${spend} · balance ${bal}`, innerW),
          theme.styles.base,
        ),
      );
    }
  }

  const daily = data.daily ?? [];
  if (daily.length > 0) {
    lines.push(makeTextLine("", theme.styles.base, "blank"));
    const chartW = Math.min(30, Math.max(8, innerW - 4));
    const sliced = daily.slice(-chartW);
    const chart = renderSparkline(
      sliced.map(d => d.usd),
      chartW,
    );
    const peak = Math.max(0, ...sliced.map(d => d.usd));
    const range = `${sanitizeControlChars(sliced[0]!.date)}..${sanitizeControlChars(sliced[sliced.length - 1]!.date)}`;
    lines.push(makeTextLine(`30-DAY SPEND CHART (${sliced.length}d · peak $${formatUsdAmount(peak)})`, theme.styles.heading, "heading"));
    lines.push(makeTextLine(`  ${chart}`, theme.styles.accent));
    lines.push(makeTextLine(clipSingleLine(`  ${range}`, innerW), theme.styles.muted));
  }

  if (data.repairLoops || data.interruptedTasks) {
    lines.push(makeTextLine("", theme.styles.base, "blank"));
    lines.push(makeTextLine("REPAIR LOOPS & INTERRUPTED TASKS", theme.styles.heading, "heading"));
    const gaugeW = Math.min(16, Math.max(8, Math.floor(innerW / 5)));
    if (data.repairLoops) {
      const rl = data.repairLoops;
      const bar = renderProgressBar(
        rl.ratio ?? (rl.total > 0 ? rl.measured / rl.total : 0),
        gaugeW,
      );
      const medTok = rl.medianTokens !== null ? `${formatCompactCount(rl.medianTokens)} tok` : "—";
      const medUsd = rl.medianUsd !== null ? `$${formatUsdAmount(rl.medianUsd)}` : "—";
      lines.push(
        makeSpanLine([
          { text: "  Repairs      ", style: theme.styles.muted },
          { text: bar, style: theme.styles.needsYou },
          {
            text: clipSingleLine(
              ` ${rl.total} loops (${rl.measured} measured, ${rl.unmeasured} unmeasured) · med ${medTok} / ${medUsd}`,
              Math.max(4, innerW - gaugeW - 16),
            ),
            style: theme.styles.base,
          },
        ]),
      );
    }
    if (data.interruptedTasks) {
      const it = data.interruptedTasks;
      const ratio =
        it.ratio ?? (it.totalTasks && it.totalTasks > 0 ? it.total / it.totalTasks : 0);
      const bar = renderProgressBar(ratio, gaugeW);
      const reason = it.topReason ? ` · top: ${sanitizeControlChars(it.topReason)}` : "";
      lines.push(
        makeSpanLine([
          { text: "  Interrupted  ", style: theme.styles.muted },
          { text: bar, style: theme.styles.fault },
          {
            text: clipSingleLine(
              ` ${it.total}${it.totalTasks ? `/${it.totalTasks}` : ""} tasks${reason}`,
              Math.max(4, innerW - gaugeW - 16),
            ),
            style: theme.styles.base,
          },
        ]),
      );
    }
  }

  if (data.projects && data.projects.length > 0) {
    lines.push(makeTextLine("", theme.styles.base, "blank"));
    lines.push(makeTextLine("PROJECTS THIS MONTH", theme.styles.heading, "heading"));
    for (const proj of data.projects) {
      lines.push(
        makeTextLine(
          clipSingleLine(`  ${sanitizeControlChars(proj.name).padEnd(20)} ${formatMeasuredSpend(proj, "session")}`, innerW),
          theme.styles.base,
        ),
      );
    }
  }

  if (data.models && data.models.length > 0) {
    lines.push(makeTextLine("", theme.styles.base, "blank"));
    lines.push(makeTextLine("MODELS", theme.styles.heading, "heading"));
    for (const model of data.models.slice(0, 6)) {
      lines.push(
        makeTextLine(
          clipSingleLine(`  ${sanitizeControlChars(model.name).padEnd(20)} ${formatHonestMoney(model)}`, innerW),
          theme.styles.base,
        ),
      );
    }
  }

  drawScrolledPane(grid, { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height }, lines, ctx);
}

function formatFusePeriodText(
  label: string,
  period: NonNullable<SystemFuseScopeView["day"]>,
): string {
  if (!period.available) return `${label}: unmeasurable`;
  const parts: string[] = [];
  if (period.spentUsdLimit !== undefined) {
    parts.push(`$${formatUsdAmount(period.spentUsd ?? 0)}/$${formatUsdAmount(period.spentUsdLimit)} spent`);
  }
  if (period.listUsdLimit !== undefined) {
    parts.push(`$${formatUsdAmount(period.listUsd ?? 0)}/$${formatUsdAmount(period.listUsdLimit)} list`);
  }
  if (period.tokensLimit !== undefined) {
    parts.push(`${formatCompactCount(period.tokens ?? 0)}/${formatCompactCount(period.tokensLimit)} tok`);
  }
  if (period.unmeasuredSessions && period.unmeasuredSessions > 0) {
    parts.push(`${period.unmeasuredSessions} unmeasured`);
  }
  return `${label}: ${parts.length > 0 ? parts.join(", ") : "ok"}`;
}

function renderFuseHaltTab(
  grid: CellGrid,
  rect: Rect,
  ctx: InspectorRenderContext,
): void {
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);
  const data = ctx.inspectorData?.system?.fuseHalt;
  const isOwner = ctx.state.role === "owner";
  const lines: StyledLine[] = [];

  lines.push(makeTextLine("SPEND FUSE CEILINGS", theme.styles.heading, "heading"));
  const scopes = data?.fuseScopes ?? [];
  if (data?.fuseReadable === false) {
    lines.push(makeTextLine("  ◆ Fuse record unreadable: launch counts and project states are unknown.", theme.styles.fault));
  } else if (scopes.length === 0) {
    lines.push(makeTextLine(`  ${pendingText(ctx)}`, theme.styles.muted));
  } else {
    const barW = Math.min(14, Math.max(6, Math.floor(innerW / 6)));
    for (const scope of scopes) {
      const open = scope.state === "open";
      const stateText = open ? "◆ OPEN (TRIPPED)" : "● CLOSED (OK)";
      const stateStyle = open ? theme.styles.fault : theme.styles.working;
      const ratio = scope.hourLimit > 0 ? scope.hourLaunches / scope.hourLimit : 0;
      lines.push(
        makeSpanLine([
          { text: `  ${sanitizeControlChars(scope.name)} `, style: mergeStyle(theme.styles.base, { attrs: Attr.Bold }) },
          { text: stateText, style: stateStyle },
          { text: ` · ${scope.hourLaunches}/${scope.hourLimit} launches/h `, style: theme.styles.muted },
          { text: renderProgressBar(ratio, barW), style: open ? theme.styles.fault : theme.styles.accent },
        ]),
      );
      if (scope.day) {
        lines.push(makeTextLine(clipSingleLine(`    ${formatFusePeriodText("day", scope.day)}`, innerW), theme.styles.muted));
      }
      if (scope.week) {
        lines.push(makeTextLine(clipSingleLine(`    ${formatFusePeriodText("week", scope.week)}`, innerW), theme.styles.muted));
      }
      if (open && scope.tripCause) {
        const who = scope.ownerClose ? "owner must close"
          : scope.tripCause.endsWith("unmeasurable") ? "closes when the host can measure spend again" : "auto-closes when window clears";
        lines.push(
          makeTextLine(
            clipSingleLine(`    Cause: ${scope.tripCause} (${who})`, innerW),
            theme.styles.fault,
          ),
        );
      }
    }
  }
  if (data?.quietFuseProjects) {
    lines.push(makeTextLine(`  Other projects closed with no launches this hour: ${data.quietFuseProjects}`, theme.styles.muted));
  }
  if (data?.fuseWriteFailedAt) {
    lines.push(
      makeTextLine(
        clipSingleLine(`  Warning: launch record write failed at ${data.fuseWriteFailedAt}`, innerW),
        theme.styles.fault,
      ),
    );
  }
  if (data?.fuseReadable !== false) lines.push(
    makeTextLine(
      isOwner
        ? "  Owner action: [c] Close tripped fuse (confirmation required)"
        : "  Fuse controls require owner device role (read-only).",
      isOwner ? theme.styles.accent : theme.styles.muted,
    ),
  );

  lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(makeTextLine("ACTIVE HALT SCOPES", theme.styles.heading, "heading"));
  if (data?.haltReadable === false) {
    lines.push(
      makeTextLine(
        "  ◆ Halt record unreadable: whole host is halted until record is restored.",
        theme.styles.fault,
      ),
    );
  } else if (!data?.haltScopes) {
    lines.push(makeTextLine(`  ${pendingText(ctx)}`, theme.styles.muted));
  } else {
    const halts = data.haltScopes;
    if (halts.length === 0) {
      lines.push(makeTextLine("  Host: not halted · no halted projects.", theme.styles.working));
    } else {
      for (const h of halts) {
        if (!h.halted) {
          lines.push(makeTextLine(`  ● ${sanitizeControlChars(h.scope)}: not halted`, theme.styles.working));
        } else {
          const detail = [
            h.at ? `since ${sanitizeControlChars(h.at)}` : "",
            h.by ? `by ${sanitizeControlChars(h.by)}` : "",
            h.reason ? `: ${sanitizeControlChars(h.reason)}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          lines.push(
            makeTextLine(
              clipSingleLine(`  ◆ ${sanitizeControlChars(h.scope)}: HALTED ${detail}`, innerW),
              theme.styles.fault,
            ),
          );
        }
      }
    }
  }
  const { lastReceipt } = ctx.state.mutations;
  for (const problem of lastReceipt?.kind === "halt" ? haltProblems(lastReceipt.result) : []) {
    lines.push(makeTextLine(clipSingleLine(`  ${problem}`, innerW), theme.styles.fault));
  }
  lines.push(
    makeTextLine(
      isOwner
        ? "  Owner action: [h] Engage / Release Halt (confirmation required)"
        : "  Halt controls require owner device role (read-only).",
      isOwner ? theme.styles.accent : theme.styles.muted,
    ),
  );

  drawScrolledPane(grid, { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height }, lines, ctx);
}

function filterPermissionLog(
  entries: readonly SystemPermissionLogEntryView[],
  filter: "all" | "rejected" | "raised",
): SystemPermissionLogEntryView[] {
  if (filter === "rejected") return entries.filter(e => e.verdict === "reject");
  if (filter === "raised") return entries.filter(e => e.raised);
  return [...entries];
}

function renderPermissionsTab(
  grid: CellGrid,
  rect: Rect,
  ctx: InspectorRenderContext,
): void {
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);
  const data = ctx.inspectorData?.system?.permissions;
  const isOwner = ctx.state.role === "owner";
  const filter = ctx.state.system.permissionsFilter;
  const lines: StyledLine[] = [];

  lines.push(makeTextLine("PERMISSION AGENT READINESS", theme.styles.heading, "heading"));
  if (data?.ready === undefined) {
    lines.push(makeTextLine(`  ${ctx.state.role === "viewer" ? "Needs an owner or controller device." : pendingText(ctx)}`, theme.styles.muted));
  } else {
    const readyBadge = data.ready ? "● READY" : "◆ NOT READY";
    const readyStyle = data.ready ? theme.styles.working : theme.styles.fault;
    const policy = data.policyVersion !== undefined ? ` · policy v${data.policyVersion}` : "";
    const agent = data.agent ? ` · ${sanitizeControlChars(data.agent)}` : "";
    lines.push(
      makeSpanLine([
        { text: "  ", style: theme.styles.base },
        { text: readyBadge, style: readyStyle },
        { text: `${agent}${policy}`, style: theme.styles.muted },
      ]),
    );
    for (const reason of data.readinessReasons ?? []) {
      lines.push(makeTextLine(clipSingleLine(`    reason: ${reason}`, innerW), theme.styles.needsYou));
    }
    if (data.headlessTotal !== undefined || data.headlessStatus) {
      const cov =
        data.headlessActive !== undefined && data.headlessTotal !== undefined
          ? `${data.headlessActive}/${data.headlessTotal} live headless`
          : sanitizeControlChars(data.headlessStatus);
      lines.push(makeTextLine(`  Headless coverage: ${cov}`, theme.styles.muted));
    }
    if (data.lastHourDecisions !== undefined || data.lastDayDecisions !== undefined) {
      const flags = data.rateFlagCount ? ` · ${data.rateFlagCount} rate flagged` : "";
      lines.push(
        makeTextLine(
          `  Rates: ${data.lastHourDecisions ?? 0}/h · ${data.lastDayDecisions ?? 0}/24h${flags}`,
          data.rateFlagCount ? theme.styles.needsYou : theme.styles.muted,
        ),
      );
    }
    const delegated = (data.delegatedWorkspaces ?? []).filter(w => w.delegated);
    if (delegated.length > 0) {
      lines.push(
        makeTextLine(
          clipSingleLine(`  Delegated workspaces: ${delegated.map(w => w.name).join(", ")}`, innerW),
          theme.styles.base,
        ),
      );
    }
  }

  lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(
    makeTextLine(
      `OWNER-ONLY DECISION LOG · filter:${filter} [p]`,
      theme.styles.heading,
      "heading",
    ),
  );

  if (!isOwner) {
    lines.push(
      makeTextLine(
        "  Owner-only surface. Switch to an owner device key to inspect or act on permission decisions.",
        theme.styles.needsYou,
      ),
    );
  } else if (!data?.log) {
    lines.push(makeTextLine(`  ${pendingText(ctx)}`, theme.styles.muted));
  } else {
    const shown = filterPermissionLog(data.log, filter);
    if (shown.length === 0) {
      lines.push(makeTextLine(`  None of the latest ${data.log.length} decisions match filter "${filter}".`, theme.styles.muted));
    } else {
      for (const entry of shown) {
        const verdictLabel =
          entry.verdict === "reject"
            ? `reject ${sanitizeControlChars(entry.code || "")}`.trim()
            : entry.verdict === "owner"
              ? `owner ${sanitizeControlChars(entry.interruptClass || "raised")}`.trim()
              : "allow";
        const vStyle =
          entry.verdict === "reject"
            ? theme.styles.fault
            : entry.verdict === "owner"
              ? theme.styles.needsYou
              : theme.styles.working;
        const tags = [
          entry.rejectState ? sanitizeControlChars(entry.rejectState) : "",
          entry.rateFlagged ? "above usual rate" : "",
          entry.markedWrong ? "marked-wrong" : "",
        ].filter(Boolean);
        lines.push(
          makeSpanLine([
            { text: `  ${formatClock(entry.at)} `, style: theme.styles.muted },
            { text: `[${verdictLabel}]`, style: vStyle },
            {
              text: clipSingleLine(
                ` ${entry.workspace}${entry.project ? `/${entry.project}` : ""}${tags.length ? ` · ${tags.join(" · ")}` : ""}`,
                Math.max(4, innerW - 24),
              ),
              style: theme.styles.base,
            },
          ]),
        );
        lines.push(
          makeTextLine(
            clipSingleLine(
              `    ${entry.tool}: ${entry.summary} (${entry.sessionId.slice(0, 8)})`,
              innerW,
            ),
            theme.styles.muted,
          ),
        );
      }
      lines.push(
        makeTextLine(
          "  Owner actions: [r] Reopen · [u] Unlock · [m] Mark --wrong",
          theme.styles.accent,
        ),
      );
    }
  }

  drawScrolledPane(grid, { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height }, lines, ctx);
}

function renderUnderstandingTab(
  grid: CellGrid,
  rect: Rect,
  ctx: InspectorRenderContext,
  theme: ThemeTokens,
): void {
  const innerW = Math.max(1, rect.width - 2);
  const data = ctx.inspectorData?.system?.understanding;
  const lines: StyledLine[] = [];

  if (!data) {
    lines.push(makeTextLine("No Workspace Understanding data loaded (/api/understanding).", theme.styles.muted));
    lines.push(makeTextLine("Use /refresh to trigger an Understanding refresh.", theme.styles.accent));
    drawScrollablePane(
      grid,
      { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
      lines,
      0,
      theme,
    );
    return;
  }

  const workspaces = data.workspaces ?? [];
  lines.push(makeTextLine(`WORKSPACES (${workspaces.length}) · [/refresh]`, theme.styles.heading, "heading"));
  if (workspaces.length === 0) {
    lines.push(makeTextLine("  No visible workspaces.", theme.styles.muted));
  } else {
    for (const ws of workspaces) {
      const marker = ws.selected ? theme.selectedMarker : " ";
      const rev = ws.revision !== undefined ? ` r${ws.revision}` : "";
      const obs = ws.observedAt ? ` · observed ${formatClock(ws.observedAt)}` : "";
      lines.push(
        makeTextLine(
          clipSingleLine(`${marker} ${ws.name} (${ws.id})${rev}${obs}`, innerW),
          ws.selected ? theme.styles.selected : theme.styles.base,
          "list",
          ws.selected ? theme.colors.selectedRow : undefined,
        ),
      );
    }
  }

  const briefs = data.briefs ?? [];
  lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(makeTextLine(`REPOSITORY BRIEFS (${briefs.length})`, theme.styles.heading, "heading"));
  if (briefs.length === 0) {
    lines.push(makeTextLine("  No repository briefs recorded.", theme.styles.muted));
  } else {
    for (const brief of briefs) {
      const head = brief.head ? brief.head.slice(0, 8) : "unborn";
      const diag = brief.diagramsCount !== undefined ? ` · ${brief.diagramsCount} diagrams` : "";
      lines.push(
        makeTextLine(
          clipSingleLine(`  ${brief.repositoryId} · ${brief.state} · head ${head}${diag}`, innerW),
          theme.styles.accent,
        ),
      );
      lines.push(makeTextLine(clipSingleLine(`    ${brief.summary}`, innerW), theme.styles.muted));
    }
  }

  const components = data.components ?? [];
  lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(makeTextLine(`COMPONENTS (${components.length})`, theme.styles.heading, "heading"));
  if (components.length === 0) {
    lines.push(makeTextLine("  No catalog components recorded.", theme.styles.muted));
  } else {
    for (const comp of components) {
      const flags = [comp.pinned ? "pinned" : "", comp.retired ? "retired" : ""].filter(Boolean);
      const flagStr = flags.length ? ` [${flags.join(",")}]` : "";
      const repos = comp.repositories?.length ? ` · ${comp.repositories.join(", ")}` : "";
      lines.push(
        makeTextLine(
          clipSingleLine(`  • ${comp.name} (${comp.id})${flagStr}${repos}`, innerW),
          theme.styles.base,
        ),
      );
      if (comp.description) {
        lines.push(makeTextLine(clipSingleLine(`    ${comp.description}`, innerW), theme.styles.muted));
      }
    }
  }

  const behaviors = data.behaviors ?? [];
  lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(makeTextLine(`BEHAVIOR CHECKS (${behaviors.length})`, theme.styles.heading, "heading"));
  if (behaviors.length === 0) {
    lines.push(makeTextLine("  No behavior check suites configured.", theme.styles.muted));
  } else {
    for (const beh of behaviors) {
      const badge = formatStatusBadge(beh.status, theme);
      const count =
        beh.passed !== undefined && beh.total !== undefined
          ? ` ${beh.passed}/${beh.total}`
          : "";
      const summary = beh.summary ? ` · ${sanitizeControlChars(beh.summary)}` : "";
      lines.push(
        makeSpanLine([
          { text: "  ", style: theme.styles.base },
          { text: badge.text, style: badge.style },
          { text: ` ${sanitizeControlChars(beh.id)} ${sanitizeControlChars(beh.title)}${count}`, style: theme.styles.base },
          ...(summary ? [{ text: summary, style: theme.styles.muted }] : []),
        ]),
      );
    }
  }

  drawScrollablePane(
    grid,
    { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
    lines,
    ctx.inspectorData?.system?.scrollOffset ?? 0,
    theme,
  );
}

export function renderSystemView(grid: CellGrid, rect: Rect, ctx: InspectorRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  fillRect(grid, rect, theme.styles.base);

  const stale = ctx.state.freshness.visuallyStale;
  const innerW = Math.max(1, rect.width - 2);
  let y = rect.y;
  const maxY = rect.y + rect.height;

  if (y < maxY) {
    drawText(
      grid,
      rect.x + 1,
      y,
      clipSingleLine(`SYSTEM & GOVERNANCE · role:${ctx.state.role}`, innerW),
      applyStaleDim(theme.styles.heading, stale),
      innerW,
    );
    y += 1;
  }

  const activeTab: SystemSubTab = ctx.state.system.tab;
  if (y < maxY) {
    drawSubTabBar(
      grid,
      { x: rect.x, y, width: rect.width, height: 1 },
      SYSTEM_SUB_TABS,
      activeTab,
      theme,
    );
    y += 1;
  }

  const bodyRect = drawDetailNotice(grid, { x: rect.x, y, width: rect.width, height: Math.max(0, maxY - y) }, ctx);
  if (bodyRect.height <= 0) return;

  switch (activeTab) {
    case "resources":
      renderResourcesTab(grid, bodyRect, ctx);
      break;
    case "usage":
      renderUsageTab(grid, bodyRect, ctx);
      break;
    case "fuse":
      renderFuseHaltTab(grid, bodyRect, ctx);
      break;
    case "permissions":
      renderPermissionsTab(grid, bodyRect, ctx);
      break;
    case "understanding":
      renderUnderstandingTab(grid, bodyRect, ctx, theme);
      break;
  }
}
