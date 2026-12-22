# Replay the relay rule offline

Run the synthetic trace from the repository root on an enrolled runner.

```sh
infinite-check -- node --import tsx scripts/eval-relay.ts tests/fixtures/eval-relay/job.json
```

The owner requires at most 100 ms. The two reviews report 114 and 113 ms with a 2 ms tolerance. Expect one eligible boundary, one first proposal and one simulated use. Change the second value to 107 to see `progress`, 101 for `within-tolerance` or 100 for `target-met`.

Use one sanitized goal per regular UTF-8 JSON file, at most 1 MiB. Include up to 256 cycles and 256 ordered requests. Each request names the next cycle and its selected parent. Include one row per request ID after reconciling retries. Only `schedule: "allowed"` permits a creation result. Omit a missing fact. The rule skips incomplete evidence and never looks past a missing or unreviewed cycle.

List all active metrics and the full write scope at each review and request. Copy the observation rows from the final check round. The profile identifies the frozen calibration, protected files and measurement versions. The input author declares these facts, the pin results, scheduler decisions, authority and backend capabilities. This example uses synthetic identifiers. The CLI does not authenticate receipts, measure code or start teams.

The report lists reasons in request order. `eligibleBoundaries` includes later qualifying requests marked `already-used`. The first qualifying request per goal revision counts once in `firstProposals`. Only a declared confirmed creation consumes a simulated use. The declaration totals include ordinary starts even when the rule skips a handoff. No result demonstrates a live handoff or a performance benefit.

Exit 0 means the trace replayed, including any skips. Exit 1 means the CLI could not read a valid trace.
