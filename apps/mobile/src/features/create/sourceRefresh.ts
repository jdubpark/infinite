export const REFRESH_UNAVAILABLE = "This host does not allow refresh over remote access yet.";

export function refreshLabel(refreshing: boolean) {
  return refreshing ? "Refreshing…" : "Refresh from GitHub";
}

export function refreshErrorMessage(error: { status?: number; message: string }) {
  return error.status === 403 || error.status === 404 ? REFRESH_UNAVAILABLE : error.message;
}
