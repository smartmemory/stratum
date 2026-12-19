# Read lesson evidence

[Design](design.md) · [Record](feature.json)

- [x] Share existing receipt checks and outcome classification in ts/src/learn/select.ts and outcomes.ts (existing).
- [x] Expose stratum.lesson-evidence.v1 using ts/src/learn/evidence.ts (new) and ts/src/cli/learn.ts (existing).
- [x] Exercise a real failure, offer, success, retirement, scope and partial data in ts/tests/learn/outcomes.test.ts (existing).
- [x] Separate fresh executable startup from the timed Git lookup in ts/tests/learn/lifecycle.test.ts (existing). The original 50 ms timeout and retry check passed after verifying that the readiness invocation cannot write the marker.
