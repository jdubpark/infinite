import { findSecret } from "../evidence/secret-scan.js";

export function credentialClass(visible: unknown): string | undefined {
  const found = findSecret(visible, { token: "", url: "" })?.cls;
  if (found) return found;
  return /fm2_[A-Za-z0-9_-]{16,}/.test(JSON.stringify(visible) ?? "") ? "sprite-token" : undefined;
}

export class CredentialRefusal extends Error {
  constructor(readonly cls: string) {
    super("Sprite launch contains private credentials");
  }
}

export function checkCredentials(visible: object) {
  const cls = credentialClass(visible);
  if (cls) throw new CredentialRefusal(cls);
}
