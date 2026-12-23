# Review instructions

Failure in this repository means that the host acts without the owner's authority or records something that did not happen. Examples are a permission approved outside its delegation, one workspace's content reaching another, and owner input that is lost or typed twice. That is always Important.
Style, naming, and refactoring suggestions are Nit at most. Report at most five Nits.

`AGENTS.md` holds the rules on private information, cloud-only checks, and simulators for durable state. Apply them from there.

## Always check

Paths without a directory are in `packages/host/src`.

- Reviewer isolation: a permission reviewer or OpenCode 2 member launch must not load configuration, environment variables, plugins, or executables that the agent account can write. Check `launch.ts`, `permission-reviewer.ts`, `opencode-isolation.ts`, `reviewer-isolation.ts`, and the wrappers in `deploy/ubuntu`, for direct and sudo launches. (#447, #472, #525)
- Permission decisions: when a change touches reviewer prompts, permission classes, or pilot cases, trace one request through the class rules, the light tier, and the strong tier. An interrupt class goes to the owner before any reject, and no tier allows a request outside the assigned task. (#526, #528)
- Workspace audience: code that reads project notes or links, or that starts, steers, or answers work from Slack, must check the current enrollment when it runs, because a saved ID or path can now belong to another repository. Check `project-context.ts`, `intake-audience.ts`, and their callers. (#365, #373, #386)
- Request receipts: a steer, resume, or revocation saves its receipt in the same save as its effect, with nothing awaited between them. Without that, a retry after a host stop reports success for an action that never happened; check every caller of `recordReceipt`. (#207, #216)
- Stopped commands: a delivered signal, a closed output, or a leader's exit does not prove that a command's processes ended. Code that resumes a run or removes its directories must wait for the census in `team-command-fence.ts`. (#414, #415, #435)
- Refused requests: when the worker or host refuses a request, both sides must end in the same state, by a restore or a retry. The client must handle the refusal and keep the text the owner typed. (#388, #401, #427)
- Screen redraws: a spinner, counter, or transcript redraw must not change a prompt's fingerprint or count as new activity. A change to `prompts.ts` or `screen-activity.ts` in `packages/attention/src` needs a test that redraws the same dialog. (#396, #524)
- Reply deadlines: a timer that fails a pending reply must use `replyDeadline` (`deadline.ts`) or `destroyWhenSilent` (`ipc.ts`), so that a reply that arrived during an event-loop stall still counts. (#360, #400, #438)

## Evidence

- A claim about behavior needs a file and a line.
- If a bug is part of a pattern, say so once and list every place it occurs.
- On a re-review, look at the new changes only and leave closed findings closed.

## Skip

- Lockfiles, generated code, and anything `npm run check` already catches: types, tests, file size, and comments in source files.
