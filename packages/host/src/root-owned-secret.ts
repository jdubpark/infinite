import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export function readRootOwnedSecretText(path: string, { trustedUid = 0, maxBytes, tooLarge, failure }: {
  trustedUid?: number;
  maxBytes: number;
  tooLarge: string;
  failure: (reason: string) => Error;
}): string {
  const trusted = (uid: number) => uid === 0 || uid === trustedUid;
  if (!isAbsolute(path) || resolve(path) !== path) throw failure("unsafe (the path must be absolute and normalized)");
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    let info;
    try { info = lstatSync(directory); } catch { throw failure("unreadable"); }
    if (info.isSymbolicLink() || !info.isDirectory()) throw failure(`unsafe (${directory} is not a real directory)`);
    if (!trusted(info.uid) || (info.mode & 0o022) !== 0) throw failure(`unsafe (${directory} is writable by an account other than root)`);
    if (directory === "/") break;
  }
  let fd: number;
  try { fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK); }
  catch (error) { throw failure((error as NodeJS.ErrnoException).code === "ELOOP" ? "unsafe (a symbolic link)" : "unreadable"); }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw failure("unsafe (not a regular file)");
    if (!trusted(info.uid)) throw failure("unsafe (not owned by root)");
    if ((info.mode & 0o027) !== 0) throw failure("unsafe (writable by its group or open to other users)");
    if (info.size > maxBytes) throw failure(tooLarge);
    try { return readFileSync(fd, "utf8"); } catch { throw failure("unreadable"); }
  } finally { closeSync(fd); }
}
