# Compare the same failed attempt in two fresh sessions

From the repository root, run the trusted route table example on an enrolled runner.

```sh
infinite-check -- node --import tsx scripts/eval-handoff.ts tests/fixtures/eval-handoff/job.json
```

The example uses one repair program that fills the first missing route. Each task starts from a different failed attempt.

| Task | Partial edit | Retain the edit | Start clean |
| --- | --- | --- | --- |
| Add home and help | Home has the correct prefix. | The repair adds help and passes. | The repair adds home and leaves help missing. |
| Add home | Home has a stale prefix. | The repair leaves the wrong home route in place. | The repair adds home with the correct prefix and passes. |

Each treatment resolves one of the two tasks. Check the JSON for `paired.retainedOnly = 1` and `paired.cleanOnly = 1`. These synthetic cases demonstrate how the same recovery rate can hide different outcomes. They measure neither provider performance nor cost.

## Prepare another case

Use a developer-authored job and standalone JavaScript modules. Review every module before running it. Use only nonprivate inputs. The CLI runs trusted code under the runner account. The Node permission settings restrict file and child process access. They cannot isolate hostile programs or guarantee network isolation. Never use a job or module supplied by a candidate, launch a provider, execute candidate text or load credentials.

Copy [job.json](job.json) and the modules it references. Keep the programs outside the selected files. Module paths resolve from the job directory. Set `baseCommit` to an approved full commit ID or use `HEAD` to pin the current commit once. The CLI reads exact regular UTF-8 files from Git. It ignores local edits and never writes into the repository. Each job, module and serialized request must fit in 1 MiB.

For each task, give a unique task ID and source trial combination. Include the objective, binding steering and owner decisions in the capsule. List existing writable files in `capsule.task.paths` and protected files in `ownerPaths`. The developer must confirm all owner work is in the base and outside the writable files. Use `ownerWork: "unknown"` or `decision: "required"` when that cannot be established. The CLI stops in either case. It cannot identify owner lines within a writable file.

An integrated reference patch or mined commit cannot supply a failed checkout. Set `reproduce` to null for a missing checkpoint. Otherwise the CLI runs the reproduction once, requires changed files and verifies the named check still fails. Both treatments share the resulting checkpoint identity. The CLI keeps the selected file maps in memory and never reads or writes the live trial cache.

Each module exports one default function. It runs in a new process with an empty working directory, fresh home and temporary directory. The job's `allowanceMs` limits each invocation separately. The host sends JSON over standard input and captures the serialized return value. Keep standard output free of logs.

| Program | Input | Return value |
| --- | --- | --- |
| Reproduce and repair | `{ capsule, files }` | `{ edits, decision, usage }`. Map each edited path to its replacement text. Return `"required"` for a pending decision or `"settled"` otherwise. |
| Evaluate | `{ files, inputs }` | Return a Boolean for every required check, keyed by name. The evaluator receives the held-out inputs. |
| Review | `{ capsule, files, base }` | Return `{ verdict, usage }` with `"approved"`, `"changes-requested"` or `"decision-required"`. |

Use a recognized model family or a distinct `offline-` name with a lowercase alphanumeric suffix for each independent fixture author. The reviewer must differ from both contributors and use a separate program. The CLI trusts declared provenance. Review is an offline fixture verdict only. It supplies no provider review, delivery approval or production outcome.

## Read the report

A trial resolves only if all required checks pass and the review approves that exact file map. Each matched pair contributes once to each denominator, including failures and timeouts. A regression loses a check that passed at the base. Lost valid work counts checks that first passed on the failed attempt and fail again after repair. Unknown results remain null.

The `paired` counts sum to `matched`. If either trial lacks a complete result, the pair contributes only to `incomplete`. The other pairs count once under `retainedOnly`, `cleanOnly`, `bothResolved` or `neitherResolved`. A missing verdict cannot give the other treatment a win.

The trial's `stage` records where it ended. Read it with `reason` to distinguish a repair timeout, an evaluator error and a reviewer failure. Each arm counts missing check results or missing required review verdicts as `incomplete`. These trials stay in the denominator. A failed check or a request for changes is a complete negative result. Count those results with `trials - resolved - incomplete`. The `timedOut` count overlaps `incomplete`.

The attempt count follows repair loop metrics. It includes the triggering failed check, repair launch, subsequent check and review launch when reached. Trial duration starts at repair and includes checks and review. Pair elapsed time also includes preparation and reproduction. Supply `usage` as `{ tokens, usd }` only when fully priced. Pass null otherwise. A trial needs complete usage for every participating repair and review program to count as priced.

Exit 0 means at least one pair ran. Inspect the results and coverage gaps even then. Exit 1 indicates invalid input or no matched pair. Exit 2 stops the batch for a safety condition. If the host stops while loading the job or shared programs, the report gives a top-level `reason` and counts every task in `notRun`. If it stops during a task, the report lists that task in `gaps` and counts subsequent tasks in `notRun`. The totals satisfy `requested = matched + gaps.length + notRun`.
