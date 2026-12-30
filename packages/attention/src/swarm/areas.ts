export function areaOf(path: string, areas: ReadonlySet<string> | undefined): string {
  const dirs = path.split("/").slice(0, -1);
  if (!areas) return dirs.slice(0, 2).join("/") || ".";
  for (let depth = dirs.length; depth >= 1; depth--) {
    const candidate = dirs.slice(0, depth).join("/");
    if (areas.has(candidate)) return candidate;
  }
  return ".";
}

export function areaOfOwned(path: string, areas: ReadonlySet<string> | undefined): string {
  const clean = path.replace(/\/+$/, "");
  if (areas) return areaOf(`${clean}/_`, areas);
  const isFile = /\.[A-Za-z0-9]{1,8}$/.test(clean.split("/").pop() ?? "");
  return areaOf(isFile ? clean : `${clean}/_`, undefined);
}

export const usablePath = (path: string) => path.length > 0 && !path.startsWith("/") && !path.split("/").includes("..") && !path.includes("\0");
