import { findSecret } from "../evidence/secret-scan.js";

export function checkCredentials(visible: object) {
  const encoded = JSON.stringify(visible);
  if (findSecret(visible, { token: "", url: "" }) || /fm2_[A-Za-z0-9_-]{16,}/.test(encoded))
    throw new Error("Sprite launch contains private credentials");
}
