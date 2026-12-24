import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectSetup } from "../packages/host/src/project-setup.js";
import { git, setupFixture } from "./project-setup-fixture.js";

const ONLY = process.env.PROJECT_SETUP_SIM_SEED;
const COUNT = Number(process.env.PROJECT_SETUP_SIM_SEEDS ?? 8);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => index + 1) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "PROJECT_SETUP_SIM_SEED and PROJECT_SETUP_SIM_SEEDS take integers");
const STEPS = 14;
const REPOSITORIES = ["example/alpha", "example/beta"];
const PATHS = ["work/one", "work/two", "work/three"];

type Invariant = "one-project-per-repository" | "a-failed-add-leaves-no-project" | "a-ready-project-is-at-the-base-head";
type Mutation = "forgets-no-interrupted-add" | "ignores-known-projects" | "keeps-failed-registrations" | "skips-the-adoption-check";
class Broken extends Error { constructor(readonly invariant: Invariant, detail: string) { super(`${invariant}: ${detail}`); } }

function random(seed: number) {
  let state = seed >>> 0;
  return (limit: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % limit;
  };
}

async function simulate(seed: number, mutation?: Mutation) {
  const next = random(seed), f = setupFixture(), trace: string[] = [];
  try {
    const heads = new Map(REPOSITORIES.map(repository => [repository, f.publish(repository, { "README.md": `${repository}\n` })]));
    const boot = () => f.boot(mutation !== "forgets-no-interrupted-add");
    let host = boot();
    const ready = new Set<string>();
    const setup = (enroll = host.enroll): ProjectSetup => {
      const projects = mutation === "keeps-failed-registrations" ? Object.assign(Object.create(host.projects) as typeof host.projects, { forget: () => ({ id: "", name: "", path: "" }) }) : host.projects;
      const source = mutation === "skips-the-adoption-check" ? Object.assign(Object.create(host.source) as typeof host.source, {
        refresh: async () => host.source.status("one"),
        adopt: async (id: string, wanted: { repository: string }) => {
          const followed = await host.source.adopt(id, wanted);
          const path = host.config.projects.find(project => project.id === id)!.path;
          git(path, "commit", "--allow-empty", "-m", "Drift");
          return followed;
        },
      }) : host.source;
      const made = host.setup({ enroll, projects, source });
      if (mutation === "ignores-known-projects") Object.assign(made, { following: () => undefined });
      return made;
    };
    const verify = () => {
      for (const repository of REPOSITORIES) {
        const mine = host.config.projects.filter(project => project.source?.mode === "github" && project.source.repository === repository);
        const unfinished = host.config.projects.find(project => !project.team);
        if (unfinished) throw new Broken("a-failed-add-leaves-no-project", unfinished.id);
        if (mine.length > 1) throw new Broken("one-project-per-repository", `${repository} has ${mine.length}`);
        if (ready.has(repository) && mine.length !== 1) throw new Broken("one-project-per-repository", `${repository} was lost`);
      }
    };
    for (let step = 0; step < STEPS; step += 1) {
      const repository = REPOSITORIES[next(REPOSITORIES.length)]!, path = PATHS[next(PATHS.length)]!;
      for (const id of ["one", "two", "three", "work-one", "work-two", "work-three"]) f.remoteOverrides[id] = f.originOf(repository);
      const action = ["add", "add", "add", "refuse", "crash", "advance", "restart"][next(7)]!;
      trace.push(`${action} ${repository} ${path}`);
      if (action === "restart") { host = boot(); verify(); continue; }
      if (action === "advance") { heads.set(repository, f.advance(repository)); continue; }
      const count = host.config.projects.length;
      if (action === "crash") {
        let reached!: () => void;
        const stopped = new Promise<void>(resolve => { reached = resolve; });
        const stop = () => { reached(); return new Promise<never>(() => {}); };
        let left = next(9);
        trace.push(`  stopped at step ${left}`);
        const source = host.source as unknown as { command: (cwd: string, args: string[], ...rest: unknown[]) => Promise<unknown> };
        const command = source.command.bind(host.source);
        source.command = (cwd, args, ...rest) => {
          if (left-- > 0) return command(cwd, args, ...rest);
          if (args[0] === "checkout") writeFileSync(join(cwd, "README.md"), "half");
          return stop();
        };
        const work = setup(stop).add({ repository, path }, "owner", 60_000).catch(() => {});
        await Promise.race([stopped, work]);
        host = boot(); verify(); continue;
      }
      const reply = await setup(action === "refuse" ? async () => { throw new Error("refused"); } : undefined).add({ repository, path }, "owner", 60_000).catch((error: Error & { code?: string }) => error);
      if (reply instanceof Error) {
        const expected = reply.message === "refused" || (reply as { code?: string }).code === "project-path-in-use";
        if (!expected) throw reply;
        if (host.config.projects.length > count) throw new Broken("a-failed-add-leaves-no-project", reply.message);
      } else if (reply.state === "ready") {
        ready.add(repository);
        if (reply.created && git(join(f.home, reply.name), "rev-parse", "HEAD") !== heads.get(repository))
          throw new Broken("a-ready-project-is-at-the-base-head", reply.name);
      }
      verify();
    }
    return ready.size;
  } catch (error) {
    if (error instanceof Error && !(error instanceof Broken)) error.message += `\nseed ${seed}\n${trace.join("\n")}`;
    throw error;
  } finally { f.close(); }
}

for (const seed of SEEDS) test(`project setup keeps one project per repository through failures and restarts, seed ${seed}`, { timeout: 120_000 }, async t => {
  t.diagnostic(`PROJECT_SETUP_SIM_SEED=${seed}`);
  await simulate(seed);
});

const MUTATIONS: [Mutation, Invariant][] = [
  ["forgets-no-interrupted-add", "a-failed-add-leaves-no-project"],
  ["ignores-known-projects", "one-project-per-repository"],
  ["keeps-failed-registrations", "a-failed-add-leaves-no-project"],
  ["skips-the-adoption-check", "a-ready-project-is-at-the-base-head"],
];
for (const [mutation, invariant] of MUTATIONS) test(`the project setup simulator catches a host that ${mutation}`, { timeout: 120_000, skip: ONLY !== undefined }, async () => {
  for (const seed of SEEDS) {
    const caught = await simulate(seed, mutation).then(() => undefined, (error: unknown) => error);
    if (caught instanceof Broken) { assert.equal(caught.invariant, invariant); return; }
    if (caught) throw caught;
  }
  assert.fail(`no seed caught ${mutation}`);
});
