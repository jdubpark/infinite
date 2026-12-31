export type RefusalCode = "prompt-open" | "prompt-changed" | "unsupported" | "invalid-option" | "text-not-accepted"
  | "control-busy" | "control-lost" | "snapshot-unavailable" | "resize-refused";

export class Refusal extends Error {
  constructor(readonly code: RefusalCode, message: string = code) {
    super(message);
  }
}
