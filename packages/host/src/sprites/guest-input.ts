import { findSecret } from "../evidence/secret-scan.js";
import type { TeamCommand } from "../schema-primitives.js";
import { SPRITE_HOME } from "./launch-spec.js";

const guestRoots = [SPRITE_HOME, "/opt/infinite", "/usr", "/bin", "/tmp"];
export const pathDelimiter = /[\s"'\x60\\=:;,()\[\]{}<>|&]/;

export function assertGuestPaths(text: string) {
  if (!text.includes("/")) return;
  function check(path: string) {
    if (path.startsWith("/") && (path.split("/").includes("..") ||
        !guestRoots.some(root => path === root || path.startsWith(root + "/"))))
      throw new Error("Sprite launch contains a host path outside the allowed guest directories");
  }
  check(text);
  const local = text.replace(/\b(?:https?|ssh|git|wss?):\/\/[^\s"'\x60\\<>]*/gi, "");
  for (const word of local.split(pathDelimiter)) check(word.replace(/^-[a-zA-Z](?=\/)/, ""));
}

export function checkCredentials(visible: object) {
  const encoded = JSON.stringify(visible);
  if (findSecret(visible, { token: "", url: "" }) || /fm2_[A-Za-z0-9_-]{16,}/.test(encoded))
    throw new Error("Sprite launch contains private credentials");
}

export function redactCheckCommand(command: TeamCommand): TeamCommand {
  const safe = (field: string) => {
    try {
      checkCredentials({ field });
      return field;
    } catch {
      return "[redacted]";
    }
  };
  return { command: safe(command.command), args: command.args.map(safe) };
}
