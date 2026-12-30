import { AsyncLocalStorage } from "node:async_hooks";
import type { OperationTarget } from "@infinite/remote";

export class OperationConflictError extends Error {
  readonly status = 409;
  readonly code = "request-conflict";
  readonly operationId: string;

  constructor(operationId: string, message = "This operation ID belongs to a different request.") {
    super(message);
    this.name = "OperationConflictError";
    this.operationId = operationId;
  }
}

export class OperationForbiddenError extends Error {
  readonly status = 403;
  readonly code = "operation-forbidden";
  constructor(message = "This operation belongs to another device.") {
    super(message);
    this.name = "OperationForbiddenError";
  }
}

export class OperationLookupIncompleteError extends Error {
  readonly status = 503;
  readonly code = "operation-lookup-incomplete";
  constructor(message = "Authoritative operation state could not be read completely; delivery remains uncertain.") {
    super(message);
    this.name = "OperationLookupIncompleteError";
  }
}

export interface OperationWriteContext {
  readonly operationId: string;
  readonly requestDigest?: string;
  readonly action: string;
  readonly target: OperationTarget;
  readonly subject: string;
  readonly role: string;
  recordedInTx?: boolean;
  replayed?: boolean;
}

const storage = new AsyncLocalStorage<OperationWriteContext>();

export function runWithOperationContext<T>(context: OperationWriteContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentOperationContext(): OperationWriteContext | undefined {
  return storage.getStore();
}
