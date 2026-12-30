import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { realHostPath } from "../permission-shell.js";
import type { Config } from "../types.js";

const field = z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f-\x9f]+$/).refine(value => value.trim() === value);
export const ciCheckSchema = z.object({ workflow: field, checkName: field }).strict();
export const enrollmentDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const ciProjectId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,127}$/);
const producerSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  secretFile: z.string().min(1),
  enrollmentSha256: enrollmentDigest,
}).strict();
const projectSchema = z.object({
  projectId: ciProjectId,
  checks: z.array(ciCheckSchema).min(1).max(16).refine(checks =>
    new Set(checks.map(check => [check.workflow, check.checkName].join("\0"))).size === checks.length, "Duplicate CI check"),
  producers: z.array(producerSchema).max(4).refine(producers =>
    new Set(producers.map(producer => producer.id)).size === producers.length, "Duplicate CI producer"),
}).strict();

export const ciSignalsSchema = z.object({
  allowSameIdentity: z.boolean().default(false),
  maxConsecutive: z.int().min(1).max(10).default(3),
  minGapMinutes: z.int().min(0).max(1440).default(30),
  projects: z.array(projectSchema).refine(projects =>
    new Set(projects.map(project => project.projectId)).size === projects.length, "Duplicate CI project"),
}).strict();

export type CiSettings = z.output<typeof ciSignalsSchema>;
export type CiCheck = z.output<typeof ciCheckSchema>;
export type CiHost = Pick<Config, "projects" | "teams" | "ciSignals">;
export type ProducerKey = { ready: true; secret: Buffer } | { ready: false; reason: string };

function inside(directory: string, path: string) {
  const rel = relative(directory, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export function producerKey(config: CiHost, file: string): ProducerKey {
  try {
    if (!isAbsolute(file)) return { ready: false, reason: "secret-path-not-absolute" };
    const link = lstatSync(file);
    if (link.isSymbolicLink()) return { ready: false, reason: "secret-symlink" };
    if (!link.isFile()) return { ready: false, reason: "secret-not-regular" };
    const actual = realpathSync.native(file);
    const directories = [config.teams?.workspaceDir, ...config.projects.flatMap(project => [project.path, project.teamworkDir])];
    for (const directory of directories) {
      if (!directory) continue;
      const physical = realHostPath(directory);
      if (!physical || inside(resolve(directory), resolve(file)) || inside(physical, actual))
        return { ready: false, reason: "secret-workspace-path" };
    }
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      const target = statSync(actual);
      if (!info.isFile() || info.dev !== link.dev || info.ino !== link.ino || target.dev !== info.dev || target.ino !== info.ino)
        return { ready: false, reason: "secret-file-changed" };
      if (info.uid !== process.getuid?.()) return { ready: false, reason: "secret-owner" };
      if (info.mode & 0o077) return { ready: false, reason: "secret-permissions" };
      if (info.size < 32) return { ready: false, reason: "secret-too-short" };
      const secret = readFileSync(fd);
      return secret.length >= 32 ? { ready: true, secret } : { ready: false, reason: "secret-too-short" };
    } finally { closeSync(fd); }
  } catch { return { ready: false, reason: "secret-unreadable" }; }
}
