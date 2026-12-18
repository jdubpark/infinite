export const REFRESH_UNAVAILABLE = "This host does not allow refresh over remote access yet.";

const NOT_OPEN = new Set(["remote-endpoint-denied", "route-not-found"]);

export function refreshLabel(refreshing: boolean) {
  return refreshing ? "Refreshing…" : "Refresh from GitHub";
}

export function canRefresh(source: { mode?: string } | undefined) {
  return source?.mode === "github";
}

export function refreshErrorMessage(error: { status?: number; code?: string; message: string }) {
  return (error.status === 403 || error.status === 404) && error.code && NOT_OPEN.has(error.code) ? REFRESH_UNAVAILABLE : error.message;
}
