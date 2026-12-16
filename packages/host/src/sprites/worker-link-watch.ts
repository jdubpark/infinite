import { STABLE_LINK_MS, type SpriteWorkerStarts } from "./worker-resume-state.js";

export function watchSpriteResume(starts: Pick<SpriteWorkerStarts, "attached" | "stable" | "failed">,
  epoch: number, stop: () => void) {
  let admitted = false, stable = false, stopped = false;
  let stability: NodeJS.Timeout | undefined;
  const deadline = setTimeout(() => failed("deadline"), 20_000);

  function failed(reason: "deadline" | "mismatch" | "link" = "link") {
    if (stopped) return;
    stopped = true;
    clearTimeout(deadline);
    clearTimeout(stability);
    try { starts.failed(epoch, reason); }
    finally { stop(); }
  }

  function connected(up: boolean) {
    if (stopped || stable) return;
    clearTimeout(stability);
    if (!up) return;
    if (!admitted) {
      starts.attached(epoch);
      admitted = true;
      clearTimeout(deadline);
    }
    stability = setTimeout(() => {
      try { starts.stable(epoch); stable = true; }
      catch { failed(); }
    }, STABLE_LINK_MS);
  }

  return { connected, failed };
}
