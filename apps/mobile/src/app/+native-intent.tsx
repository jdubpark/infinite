export function redirectSystemPath({ path }: { path: string }): string {
  if (path.startsWith("infinitepair://")) {
    return `/pair?pair=true&qr=${encodeURIComponent(path)}`;
  }
  const stripped = path.replace(/^\/+/, "");
  if (/^[0-9a-f]{64}\?/.test(stripped) && stripped.includes("secret=") && stripped.includes("machine=")) {
    return `/pair?pair=true&qr=${encodeURIComponent(`infinitepair://${stripped}`)}`;
  }
  return path;
}
