import type { Rect } from "./cell.js";

export type LayoutBreakpoint = "compact" | "standard" | "wide";

export type LayoutSize =
  | { readonly kind: "fixed"; readonly value: number }
  | { readonly kind: "ratio"; readonly value: number; readonly min?: number; readonly max?: number }
  | { readonly kind: "fill"; readonly weight?: number; readonly min?: number; readonly max?: number };

export function getBreakpoint(width: number): LayoutBreakpoint {
  if (width < 90) return "compact";
  if (width < 150) return "standard";
  return "wide";
}

export function insetRect(
  rect: Rect,
  top: number,
  right: number = top,
  bottom: number = top,
  left: number = right,
): Rect {
  const t = Math.max(0, Math.trunc(top));
  const r = Math.max(0, Math.trunc(right));
  const b = Math.max(0, Math.trunc(bottom));
  const l = Math.max(0, Math.trunc(left));
  const width = Math.max(0, rect.width - l - r);
  const height = Math.max(0, rect.height - t - b);
  return {
    x: rect.x + l,
    y: rect.y + t,
    width,
    height,
  };
}

function clampSize(value: number, min?: number, max?: number): number {
  let out = Math.max(0, Math.trunc(value));
  if (min !== undefined) out = Math.max(Math.max(0, Math.trunc(min)), out);
  if (max !== undefined) out = Math.min(Math.max(0, Math.trunc(max)), out);
  return out;
}

function allocateAxis(total: number, sizes: readonly LayoutSize[], gap: number): number[] {
  const count = sizes.length;
  if (count === 0) return [];
  const safeGap = Math.max(0, Math.trunc(gap));
  const usable = Math.max(0, Math.trunc(total) - safeGap * (count - 1));
  const result = new Array<number>(count).fill(0);
  let remaining = usable;

  for (let i = 0; i < count; i += 1) {
    const spec = sizes[i];
    if (spec.kind === "fixed") {
      const assigned = Math.min(remaining, Math.max(0, Math.trunc(spec.value)));
      result[i] = assigned;
      remaining -= assigned;
    }
  }

  let ratioSum = 0;
  let lastRatioIndex = -1;
  for (let i = 0; i < count; i += 1) {
    const spec = sizes[i];
    if (spec.kind === "ratio") {
      ratioSum += spec.value;
      lastRatioIndex = i;
      const desired = clampSize(Math.floor(usable * spec.value), spec.min, spec.max);
      const assigned = Math.min(remaining, desired);
      result[i] = assigned;
      remaining -= assigned;
    }
  }

  const fillIndices: number[] = [];
  let totalWeight = 0;
  for (let i = 0; i < count; i += 1) {
    const spec = sizes[i];
    if (spec.kind === "fill") {
      fillIndices.push(i);
      totalWeight += Math.max(0, spec.weight ?? 1);
    }
  }

  if (fillIndices.length > 0 && remaining > 0) {
    const fillPool = remaining;
    for (const idx of fillIndices) {
      const spec = sizes[idx] as Extract<LayoutSize, { kind: "fill" }>;
      const weight = Math.max(0, spec.weight ?? 1);
      const raw = totalWeight > 0 ? Math.floor((fillPool * weight) / totalWeight) : 0;
      const clamped = clampSize(raw, spec.min, spec.max);
      const assigned = Math.min(remaining, clamped);
      result[idx] = assigned;
      remaining -= assigned;
    }
    for (const idx of fillIndices) {
      if (remaining <= 0) break;
      const spec = sizes[idx] as Extract<LayoutSize, { kind: "fill" }>;
      const ceiling = spec.max === undefined ? Infinity : Math.max(0, Math.trunc(spec.max));
      if (result[idx] < ceiling) {
        const add = Math.min(remaining, ceiling - result[idx]);
        result[idx] += add;
        remaining -= add;
      }
    }
  } else if (fillIndices.length === 0 && lastRatioIndex !== -1 && ratioSum >= 0.999 && remaining > 0) {
    const spec = sizes[lastRatioIndex] as Extract<LayoutSize, { kind: "ratio" }>;
    const ceiling = spec.max === undefined ? Infinity : Math.max(0, Math.trunc(spec.max));
    if (result[lastRatioIndex] < ceiling) {
      result[lastRatioIndex] += Math.min(remaining, ceiling - result[lastRatioIndex]);
    }
  }

  return result;
}

export function splitHorizontal(
  rect: Rect,
  sizes: readonly LayoutSize[],
  gap = 0,
): Rect[] {
  const widths = allocateAxis(rect.width, sizes, gap);
  const safeGap = Math.max(0, Math.trunc(gap));
  const out: Rect[] = [];
  let cursorX = rect.x;

  for (let i = 0; i < widths.length; i += 1) {
    const width = widths[i];
    out.push({ x: cursorX, y: rect.y, width, height: rect.height });
    cursorX += width + safeGap;
  }

  return out;
}

export function splitVertical(
  rect: Rect,
  sizes: readonly LayoutSize[],
  gap = 0,
): Rect[] {
  const heights = allocateAxis(rect.height, sizes, gap);
  const safeGap = Math.max(0, Math.trunc(gap));
  const out: Rect[] = [];
  let cursorY = rect.y;

  for (let i = 0; i < heights.length; i += 1) {
    const height = heights[i];
    out.push({ x: rect.x, y: cursorY, width: rect.width, height });
    cursorY += height + safeGap;
  }

  return out;
}

export interface WorkbenchLayoutOptions {
  readonly railOpen?: boolean;
  readonly isDetailView?: boolean;
  readonly splitDetail?: boolean;
  readonly composerHeight?: number;
  readonly showReceiptSlot?: boolean;
  readonly primaryRatio?: number;
}

export interface WorkbenchFrameLayout {
  readonly breakpoint: LayoutBreakpoint;
  readonly viewport: Rect;
  readonly topBar: Rect;
  readonly rail: Rect | null;
  readonly railOverlay: Rect | null;
  readonly body: Rect;
  readonly primaryPane: Rect;
  readonly secondaryPane: Rect | null;
  readonly paneSplitDirection: "none" | "vertical" | "horizontal";
  readonly receiptSlot: Rect | null;
  readonly composer: Rect;
  readonly footer: Rect;
  readonly compactTabs: boolean;
}

export function workbenchFrameLayout(
  viewportSize: { readonly width: number; readonly height: number },
  options?: WorkbenchLayoutOptions,
): WorkbenchFrameLayout {
  const width = Math.max(0, Math.trunc(viewportSize.width));
  const height = Math.max(0, Math.trunc(viewportSize.height));
  const viewport: Rect = { x: 0, y: 0, width, height };
  const breakpoint = getBreakpoint(width);

  const topBarHeight = height >= 1 ? 1 : 0;
  const footerHeight = height >= 2 ? 1 : 0;
  const remainingAfterChrome = Math.max(0, height - topBarHeight - footerHeight);
  const requestedReceipt = options?.showReceiptSlot === true ? 1 : 0;
  const receiptHeight = remainingAfterChrome >= 4 ? requestedReceipt : 0;
  const maxComposer = Math.max(0, remainingAfterChrome - receiptHeight - 1);
  const requestedComposer = Math.max(1, Math.trunc(options?.composerHeight ?? 3));
  const composerHeight = Math.min(maxComposer, requestedComposer);
  const middleHeight = Math.max(0, remainingAfterChrome - receiptHeight - composerHeight);

  const topBar: Rect = { x: 0, y: 0, width, height: topBarHeight };
  const middleRect: Rect = { x: 0, y: topBarHeight, width, height: middleHeight };
  const receiptY = topBarHeight + middleHeight;
  const receiptSlot: Rect | null =
    receiptHeight > 0 ? { x: 0, y: receiptY, width, height: receiptHeight } : null;
  const composerY = receiptY + receiptHeight;
  const composer: Rect = { x: 0, y: composerY, width, height: composerHeight };
  const footer: Rect = { x: 0, y: composerY + composerHeight, width, height: footerHeight };

  let rail: Rect | null = null;
  let railOverlay: Rect | null = null;
  let body: Rect = middleRect;

  if (breakpoint === "compact") {
    if (options?.railOpen === true && middleRect.width > 0 && middleRect.height > 0) {
      const overlayW = Math.min(24, Math.max(16, Math.floor(middleRect.width * 0.7)));
      railOverlay = {
        x: middleRect.x,
        y: middleRect.y,
        width: Math.min(middleRect.width, overlayW),
        height: middleRect.height,
      };
    }
  } else if (breakpoint === "standard") {
    const showRail = options?.railOpen ?? !(options?.isDetailView ?? false);
    if (showRail && middleRect.width >= 30) {
      const [railRect, bodyRect] = splitHorizontal(
        middleRect,
        [{ kind: "fixed", value: 22 }, { kind: "fill" }],
        1,
      );
      rail = railRect;
      body = bodyRect;
    }
  } else {
    const showRail = options?.railOpen ?? true;
    if (showRail && middleRect.width >= 40) {
      const [railRect, bodyRect] = splitHorizontal(
        middleRect,
        [{ kind: "fixed", value: 24 }, { kind: "fill" }],
        1,
      );
      rail = railRect;
      body = bodyRect;
    }
  }

  const splitDetail = options?.splitDetail ?? true;
  let primaryPane: Rect = body;
  let secondaryPane: Rect | null = null;
  let paneSplitDirection: "none" | "vertical" | "horizontal" = "none";

  if (splitDetail && body.width > 0 && body.height > 0) {
    if (breakpoint === "wide" && body.width >= 20) {
      const leftRatio = options?.primaryRatio ?? 0.45;
      const rightRatio = Math.max(0.1, 1 - leftRatio);
      const [left, right] = splitHorizontal(
        body,
        [
          { kind: "ratio", value: leftRatio, min: 10 },
          { kind: "ratio", value: rightRatio, min: 10 },
        ],
        1,
      );
      primaryPane = left;
      secondaryPane = right;
      paneSplitDirection = "horizontal";
    } else if (breakpoint === "standard" && body.height >= 10) {
      const topRatio = options?.primaryRatio ?? 0.58;
      const bottomRatio = Math.max(0.1, 1 - topRatio);
      const [top, bottom] = splitVertical(
        body,
        [
          { kind: "ratio", value: topRatio, min: 4 },
          { kind: "ratio", value: bottomRatio, min: 4 },
        ],
        1,
      );
      primaryPane = top;
      secondaryPane = bottom;
      paneSplitDirection = "vertical";
    }
  }

  return {
    breakpoint,
    viewport,
    topBar,
    rail,
    railOverlay,
    body,
    primaryPane,
    secondaryPane,
    paneSplitDirection,
    receiptSlot,
    composer,
    footer,
    compactTabs: breakpoint === "compact",
  };
}
