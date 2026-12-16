import { randomUUID } from "node:crypto";
import type { Bootstrap, SessionRuntime, SpriteSessionPlacement } from "../types.js";
import type { SpriteBootstrap } from "./member-pty.js";

type PtyRuntime = Extract<SessionRuntime, { transport: "pty" }>;

export function spriteRuntimeName(runtime?: SessionRuntime): string | undefined {
  if (runtime?.transport === "sprite") return runtime.sprite.name;
  return runtime?.transport === "pty" ? runtime.sprite?.name : undefined;
}

export function codexSpriteRuntime(sprite: SpriteSessionPlacement): PtyRuntime & { sprite: SpriteSessionPlacement } {
  const { name, cwd, scratch } = sprite;
  return { id: randomUUID(), location: "cloud", transport: "pty", sprite: { name, cwd, scratch } };
}

export function codexSpriteExec(bootstrap: SpriteBootstrap): NonNullable<Bootstrap["spriteExec"]> {
  const { name, token, apiUrl, apiVersion } = bootstrap;
  return { name, token, apiUrl, apiVersion };
}
