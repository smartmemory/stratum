# Workspace lesson history

[Record](feature.json) · [Checks](plan.md) · [Delivery](../STRAT-LEARN-DELIVER-1/design.md)

The [CLI](../../../ts/src/cli/learn.ts) returns [stratum.lesson-evidence.v1](../../../ts/src/learn/evidence.ts) on explicit request. The canonical checkout owns the sidecar. The active receipt describes current selection eligibility. Decisions remain at cluster scope even when no candidate survives. Each outcome follows the first offer per revision, run and step using the existing outcome classifier. No agent adoption or causal effect can be inferred. Compose handles ship in process.

A missing run store, malformed rows and unmatched offers produce diagnostics. Never export raw failure payloads, notes files or journal snapshots. The local consumer must verify the canonical root and treat guidance and reasons as private text.

## Proposals, reported use, comparison and review (COMP-ROOM-LEARNING)

All of this lives in the same append-only `lifecycle.jsonl` and the same `stratum.lesson-evidence.v1` reading. The new fields are additions: rows and runs written before them stay readable and carry nothing that was not recorded.

- **Proposal** (`stratum learn propose`): the exact text of one revision, the reason, whom it touches (flow, steps, whether other steps with the same answer form, an optional lane), how it will be judged and the review date. It changes no state and closes no review.
- **Decision** (`stratum learn decide --approve|--decline`): one per proposal, with its own reason. It applies nothing. A text is offered only after `stratum learn apply`, whose gate is unchanged.
- **Review**: `stratum learn ack <lesson> --proposal <id>` keeps the lesson, `retire` and `dismiss` end it. The state in the reading (`undecided`, `declined`, `closed`, `replaced`, `planned`, `due`, `overdue`, `done`) is worked out from the rows and the local day on every read. An overdue review starts nothing.
- **Version of a write**: `--seen <n>` names the number of rows the caller read (`lessons[].version`). If the lesson has more by now, nothing is written and the command exits 3.
- **When a text was in the guidance** (`revisions[].applied[]`): each time it was added, with `reverted: true` when it was taken out again. It stays after a revert or a withdrawal, while `activeReceipt` is only the text in use now. When a revert happened is not stored. A revert, a withdrawal and a later text are part of the history, so they are no longer listed under `issues`.
- **Reported use** (`offers[].reportedUse`): the prompt names each lesson `(lesson <id>)` and asks for `[followed lesson <id>]` inside a text field the step already returns. Only that marker, in an answer of the step (or fan-out item) that was offered that very revision, counts. Otherwise it is `null`: not known. A step whose answer has no free text cannot report.
- **Comparison group** (`groups[]`): runs of the same flow and step, first issued between this revision's first offer and the next revision's first offer, the withdrawal or now, that got no text of the lesson. A run where the lesson was held back because the answer form changed is not comparable and is left out. `tooFew` is true below five known results on either side. The two counts do not show what caused a result.

An older Stratum reports the new rows as `invalid-decisions` and still folds the known ones correctly.
