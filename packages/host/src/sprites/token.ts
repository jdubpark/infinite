import { readRootOwnedSecretText } from "../root-owned-secret.js";

export function readSpritesToken(path: string, { trustedUid = 0 }: { trustedUid?: number } = {}): string {
  const token = readRootOwnedSecretText(path, {
    trustedUid, maxBytes: 8192, tooLarge: "too large", failure: reason => new Error(`Sprites token is ${reason}`),
  }).trim();
  if (!/^fm2_[\x21-\x7e]{16,4096}$/.test(token)) throw new Error("Invalid Sprites token");
  return token;
}
