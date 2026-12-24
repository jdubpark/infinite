import { findSecret } from "../evidence/secret-scan.js";

export function credentialClass(visible: object) {
  const encoded = JSON.stringify(visible);
  return findSecret(visible, { token: "", url: "" })?.cls ??
    (/fm2_[A-Za-z0-9_-]{16,}/.test(encoded) ? "sprite-token" as const : undefined);
}

export function checkCredentials(visible: object) {
  if (credentialClass(visible)) throw new Error("Sprite launch contains private credentials");
}
