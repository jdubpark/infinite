import { AsyncLocalStorage } from "node:async_hooks";
import type express from "express";
import type { FenceDrainResult } from "./authority/effect-gate.js";
import type { ScopeKey } from "./authority/types.js";

export type PermissionFence = { deliveryFence?: "uncertain" };
export type AuthorityFence = { deliveryFence?: "uncertain"; authorityFence?: "uncertain" };

export interface RequestTrackedDrain {
  scopes: ScopeKey[];
  promise: Promise<FenceDrainResult>;
}

export interface RequestFenceContext {
  drains: RequestTrackedDrain[];
  scopes: ScopeKey[];
}

const requestFenceStorage = new AsyncLocalStorage<RequestFenceContext>();

export function registerRequestFenceDrain(scopes: readonly ScopeKey[], promise: Promise<FenceDrainResult>): void {
  const ctx = requestFenceStorage.getStore();
  if (!ctx || scopes.length === 0) return;
  ctx.drains.push({ scopes: [...scopes], promise });
}

export function registerRequestFenceScopes(scopes: readonly ScopeKey[]): void {
  const ctx = requestFenceStorage.getStore();
  if (!ctx || scopes.length === 0) return;
  ctx.scopes.push(...scopes);
}

export function authorityWriteFence(
  settle: (context: RequestFenceContext) => Promise<AuthorityFence>,
): express.RequestHandler {
  return (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const ctx: RequestFenceContext = { drains: [], scopes: [] };
    const json = res.json.bind(res);
    let settling = false;
    res.json = (body?: unknown) => {
      if (settling || res.headersSent) return json(body);
      settling = true;
      const localScopes = Array.isArray(res.locals.fencedScopes)
        ? (res.locals.fencedScopes as ScopeKey[])
        : [];
      const merged: RequestFenceContext = {
        drains: [...ctx.drains],
        scopes: [...ctx.scopes, ...localScopes],
      };
      void Promise.resolve().then(() => settle(merged)).catch((): AuthorityFence => ({ deliveryFence: "uncertain", authorityFence: "uncertain" })).then(fence => {
        if (res.headersSent || res.destroyed) return;
        const hasFence = fence.deliveryFence !== undefined || fence.authorityFence !== undefined;
        json(hasFence && body !== null && typeof body === "object" && !Array.isArray(body) ? { ...body, ...fence } : body);
      });
      return res;
    };
    requestFenceStorage.run(ctx, () => next());
  };
}

export function permissionWriteFence(settle: () => Promise<PermissionFence>): express.RequestHandler {
  return authorityWriteFence(() => Promise.resolve().then(settle).catch((): PermissionFence => ({ deliveryFence: "uncertain" })));
}
