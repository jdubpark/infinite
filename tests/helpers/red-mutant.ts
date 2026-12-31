import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export interface SourceMutation {
  readonly target: string;
  readonly replacement: string;
  readonly all?: boolean;
}

function resolveSpecifier(specifier: string, sourceAbsPath: string): string {
  if (specifier.startsWith("node:") || specifier.startsWith("file:")) {
    return specifier;
  }
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    let target = resolve(dirname(sourceAbsPath), specifier);
    if (target.endsWith(".js") && !existsSync(target)) {
      const tsCandidate = `${target.slice(0, -3)}.ts`;
      const tsxCandidate = `${target.slice(0, -3)}.tsx`;
      if (existsSync(tsCandidate)) target = tsCandidate;
      else if (existsSync(tsxCandidate)) target = tsxCandidate;
    }
    return pathToFileURL(target).href;
  }
  try {
    return import.meta.resolve(specifier);
  } catch {
    const req = createRequire(sourceAbsPath);
    return pathToFileURL(req.resolve(specifier)).href;
  }
}

function rewriteImports(source: string, sourceAbsPath: string): string {
  return source.replace(
    /(^|\s)from\s+(["'])([^"']+)\2(?=\s*(?:;|\r?\n|$))/g,
    (_match, lead: string, quote: string, spec: string) => `${lead}from ${quote}${resolveSpecifier(spec, sourceAbsPath)}${quote}`,
  );
}

export async function loadMutatedModule<T>(
  repoRelativePath: string,
  mutations: readonly SourceMutation[],
): Promise<{ readonly mod: T; readonly cleanup: () => void }> {
  const sourceAbsPath = resolve(REPO_ROOT, repoRelativePath);
  let source = readFileSync(sourceAbsPath, "utf8");
  for (const mutation of mutations) {
    if (!source.includes(mutation.target)) {
      throw new Error(`Mutation target not found in ${repoRelativePath}: ${mutation.target.slice(0, 80)}`);
    }
    const next = mutation.all
      ? source.replaceAll(mutation.target, mutation.replacement)
      : source.replace(mutation.target, mutation.replacement);
    if (next === source) {
      throw new Error(`Mutation was a no-op in ${repoRelativePath}`);
    }
    source = next;
  }
  const rewritten = rewriteImports(source, sourceAbsPath);
  const dir = mkdtempSync(join(tmpdir(), "inf-mutant-"));
  const outPath = join(dir, basename(sourceAbsPath));
  writeFileSync(outPath, rewritten, "utf8");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  try {
    const mod = await import(pathToFileURL(outPath).href) as T;
    return {
      mod,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
