import tokens from "../../design-tokens.json" with { type: "json" };

export const { space, radius, breakpoint, iconSize: icon, strokeWidth: stroke } = tokens;

export function readingWidth(windowWidth: number) {
  return Math.min(windowWidth, breakpoint.large);
}

export function fitsInline(width: number, fontScale: number) {
  return readingWidth(width) / Math.max(1, fontScale) >= breakpoint.medium;
}

export const touchTarget = 48;
const tabWidth = { sessions: 56, understand: 80 } as const;

export function tabMetrics(availableWidth: number, fontScale: number) {
  const minimum = 3 * touchTarget + tabWidth.sessions + tabWidth.understand;
  const scale = Math.max(1, Math.min(fontScale, 1.5, availableWidth / minimum));
  return {
    scale,
    sessions: Math.round(tabWidth.sessions * scale),
    understand: Math.round(tabWidth.understand * scale),
  };
}
