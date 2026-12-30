import { createHash, hkdfSync, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { unsealWith, writeSealed } from "./vault.js";

export type LocalDraft = { text: string; state: "draft" | "uncertain"; requestId?: string };
type StoredDraft = LocalDraft & { pid: number; updatedAt: number };
const validText = (text: unknown): text is string => typeof text === "string" && text.length <= 32000 && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text);
function parseStoredDraft(raw: unknown): StoredDraft {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid draft record");
  }
  const record = raw as Record<string, unknown>;
  if (
    !validText(record.text)
    || (record.state !== "draft" && record.state !== "uncertain")
    || typeof record.pid !== "number"
    || !Number.isSafeInteger(record.pid)
    || record.pid < 0
    || typeof record.updatedAt !== "number"
    || !Number.isFinite(record.updatedAt)
    || (record.requestId !== undefined && typeof record.requestId !== "string")
    || (record.state === "uncertain" && !/^[a-f0-9-]{36}$/.test(record.requestId ?? ""))
  ) {
    throw new Error("Invalid draft record");
  }
  return {
    text: record.text,
    state: record.state,
    pid: record.pid,
    updatedAt: record.updatedAt,
    ...(record.requestId !== undefined ? { requestId: record.requestId } : {}),
  };
}
const alive = (pid: number) => {
  if (pid === 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
};

export function localDraftStore(
  configFile: string,
  identity: {
    origin: string;
    token?: string;
    secretMaterial?: string;
    auth?: { privateKeySeed: string };
    sessionId: string;
    projectId: string;
    runtimeId?: string;
  },
  report: (message: string) => void,
) {
  const secretMaterial = identity.secretMaterial ?? identity.token ?? identity.auth?.privateKeySeed;
  if (!secretMaterial) throw new Error("Local draft store requires device secret material");
  const scope = JSON.stringify(["cli-draft-v1", identity.origin, identity.sessionId, identity.projectId, identity.runtimeId ?? null]);
  const key = Buffer.from(hkdfSync("sha256", secretMaterial, scope, "infinite-local-draft", 32));
  const bucket = createHash("sha256").update(key).digest("hex");
  const parent = join(dirname(configFile), "drafts"), directory = join(parent, bucket);
  const file = join(directory, `${randomUUID()}.sealed`);
  let recovered: string | undefined, value: LocalDraft | undefined, timer: ReturnType<typeof setTimeout> | undefined, warned = false;
  const failed = () => { if (!warned) { warned = true; report("Local draft recovery is unavailable. Keep this editor open or copy the text before leaving. Nothing was sent."); } return false; };
  const privateDirectory = (path: string) => {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error("Unsafe draft directory");
  };
  const remove = (path: string | undefined) => { if (path) try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } };
  const flush = (pid = process.pid) => {
    clearTimeout(timer); timer = undefined;
    try {
      if (value?.text) {
        privateDirectory(parent); privateDirectory(directory);
        writeSealed(file, key, scope, { ...value, pid, updatedAt: Date.now() } satisfies StoredDraft);
      } else remove(file);
      remove(recovered); recovered = undefined; warned = false; return true;
    } catch { return failed(); }
  };
  return {
    restore(): LocalDraft | undefined {
      if (value) return value;
      try {
        let files: string[];
        try { files = readdirSync(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
        privateDirectory(parent); privateDirectory(directory);
        if (files.length > 256) throw new Error("Too many local drafts");
        const candidates: { path: string; value: StoredDraft }[] = [];
        for (const name of files) {
          if (!/^[a-f0-9-]{36}\.sealed$/.test(name)) continue;
          const path = join(directory, name), fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size > 512 * 1024 || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error("Unsafe draft record");
            const draft = unsealWith(key, scope, readFileSync(fd, "utf8"), parseStoredDraft);
            if (draft.text && !alive(draft.pid)) candidates.push({ path, value: draft });
          } finally { closeSync(fd); }
        }
        const selected = candidates.sort((a, b) => b.value.updatedAt - a.value.updatedAt)[0];
        if (selected) {
          recovered = selected.path; value = selected.value;
          report(selected.value.state === "uncertain" ? "A previous draft insertion is unconfirmed. Ctrl+E reviews it; it will not be sent again automatically." : "Recovered an unsent local draft. Ctrl+E opens it; nothing has been sent.");
          if (candidates.length > 1) report("Other recovered drafts remain saved. Reopen the editor after inserting or discarding this draft to review the next one.");
        }
        return value;
      } catch { failed(); return; }
    },
    save(next: LocalDraft, immediately = false) {
      if (!validText(next.text)) return failed();
      value = next;
      if (immediately) return flush();
      if (!timer) { timer = setTimeout(flush, 200); timer.unref(); }
      return true;
    },
    clear() { value = undefined; return flush(); },
    close() { return flush(0); },
  };
}

export function migrateCliLocalStateToV2(params: {
  configPath: string;
  origin: string;
  legacyToken: string;
  v2PublicKey: string;
  v2PrivateKeySeed: string;
  sessions?: readonly { id: string; projectId?: string; runtime?: { id?: string } }[];
  projectIds?: readonly string[];
  teamIds?: readonly string[];
  missionIds?: readonly string[];
  decisionKeys?: readonly string[];
}): { migrated: number; failed: number } {
  const baseDir = dirname(params.configPath);
  const normalizedOrigin = new URL(params.origin).origin;
  const oldTeamDir = join(baseDir, "team-cli", createHash("sha256").update(`${normalizedOrigin}\n${params.legacyToken}`).digest("hex"));
  const newTeamDir = join(baseDir, "team-cli", createHash("sha256").update(`${normalizedOrigin}\n${params.v2PublicKey}`).digest("hex"));
  const copyTreeIfMissing = (srcDir: string, dstDir: string) => {
    mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(srcDir)) {
      const src = join(srcDir, name);
      const dst = join(dstDir, name);
      const stat = lstatSync(src);
      if (stat.isDirectory()) {
        copyTreeIfMissing(src, dst);
      } else if (stat.isFile() && !existsSync(dst)) {
        copyFileSync(src, dst);
        chmodSync(dst, 0o600);
      }
    }
  };
  if (oldTeamDir !== newTeamDir && existsSync(oldTeamDir)) {
    copyTreeIfMissing(oldTeamDir, newTeamDir);
  }

  let migrated = 0;
  let failed = 0;
  const draftsRoot = join(baseDir, "drafts");
  if (!existsSync(draftsRoot)) return { migrated, failed };
  const scopes = new Set<string>();
  const addScope = (origin: string, sessionId: string, projectId: string, runtimeId?: string) => {
    scopes.add(JSON.stringify(["cli-draft-v1", origin, sessionId, projectId, runtimeId ?? null]));
  };
  const addOriginScopes = (sessionKey: string, projectId: string, runtimeId?: string) => {
    addScope(params.origin, sessionKey, projectId, runtimeId);
    if (normalizedOrigin !== params.origin) addScope(normalizedOrigin, sessionKey, projectId, runtimeId);
  };
  const projectCandidates = new Set<string>(["workbench", ...(params.projectIds ?? [])]);
  for (const session of params.sessions ?? []) {
    if (session.projectId) projectCandidates.add(session.projectId);
    for (const projectId of session.projectId ? [session.projectId, "workbench"] : ["workbench"]) {
      addOriginScopes(session.id, projectId, session.runtime?.id);
      addOriginScopes(session.id, projectId, undefined);
    }
  }
  for (const projectId of projectCandidates) {
    for (const key of ["board", `board:${projectId}`, "mission", "team", "create", "create-team", "create-mission"]) {
      addOriginScopes(key, projectId, undefined);
    }
    for (const teamId of params.teamIds ?? []) addOriginScopes(`team:${teamId}`, projectId, undefined);
    for (const missionId of params.missionIds ?? []) addOriginScopes(`mission:${missionId}`, projectId, undefined);
    for (const decisionKey of params.decisionKeys ?? []) addOriginScopes(`decision:${decisionKey}`, projectId, undefined);
  }
  for (const scope of scopes) {
    const oldKey = Buffer.from(hkdfSync("sha256", params.legacyToken, scope, "infinite-local-draft", 32));
    const oldBucket = createHash("sha256").update(oldKey).digest("hex");
    const oldDir = join(draftsRoot, oldBucket);
    if (!existsSync(oldDir)) continue;
    const newKey = Buffer.from(hkdfSync("sha256", params.v2PrivateKeySeed, scope, "infinite-local-draft", 32));
    const newBucket = createHash("sha256").update(newKey).digest("hex");
    if (oldBucket === newBucket) continue;
    const newDir = join(draftsRoot, newBucket);
    let files: string[];
    try { files = readdirSync(oldDir); } catch { failed += 1; continue; }
    for (const name of files) {
      if (!/^[a-f0-9-]{36}\.sealed$/.test(name)) continue;
      const src = join(oldDir, name);
      const dst = join(newDir, name);
      if (existsSync(dst)) continue;
      try {
        const draft = unsealWith(oldKey, scope, readFileSync(src, "utf8"), parseStoredDraft);
        mkdirSync(newDir, { recursive: true, mode: 0o700 });
        writeSealed(dst, newKey, scope, draft);
        unlinkSync(src);
        migrated += 1;
      } catch {
        failed += 1;
      }
    }
  }
  return { migrated, failed };
}
