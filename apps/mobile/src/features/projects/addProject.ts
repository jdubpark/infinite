export const GITHUB_ACCESS_URL = "https://github.com/settings/installations";
export const GITHUB_NEW_URL = "https://github.com/new";

export type AddProjectReply =
  | { state: "adding"; repository: string }
  | { state: "ready"; created: boolean; id: string; name: string; repository: string; baseBranch: string };

export function repositoryFrom(text: string): string | undefined {
  const value = text.trim().replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/^git@github\.com:/i, "").replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value) ? value : undefined;
}

export async function addUntilReady(
  post: () => Promise<AddProjectReply>,
  options: { wait: () => Promise<void>; active: () => boolean; attempts?: number },
): Promise<Extract<AddProjectReply, { state: "ready" }> | undefined> {
  for (let attempt = 0; attempt < (options.attempts ?? 60) && options.active(); attempt += 1) {
    const reply = await post();
    if (reply.state === "ready") return reply;
    await options.wait();
  }
  if (!options.active()) return undefined;
  throw new Error("The host is still cloning this repository. It appears under Projects when it is ready.");
}
