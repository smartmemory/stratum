import { useState } from "react";
import { useLoad } from "../context";
import type { RunDetail, RunSummary } from "../data-client";
import { compareRuns, firstDifference, firstTurn, type CompareRow, type CompareSide, type Difference } from "../model/compare";
import { runTone } from "../model/status";
import { clockTime, formatDuration, money, relativeTime, stepTiming } from "../model/timing";
import { CopyText } from "../nav";
import { Empty, ErrorLine, projectText, Spinner, StatusPill } from "./bits";
import { Json } from "./StepDrawer";

export interface RunCompareProps {
  /** The run the person came from: it stands on the left. */
  runId: string;
  otherId: string;
  /** The step whose results are open, when the host keeps it. Absent: the screen keeps its own and starts at the first difference. */
  stepId?: string | null;
  onSelectStep?: (stepId: string) => void;
  /** Host navigation to one of the two runs, at a step when one is named. */
  onOpenRun?: (runId: string, stepId?: string) => void;
  pollMs?: number;
}

const DIFFERENCE: Record<Difference, string> = {
  missing: "only in one run",
  status: "ended another way",
  reason: "failed for another reason",
  result: "another result",
};

const LIVE = new Set(["running", "awaiting_gate"]);

/** What became of the step, so that a skipped or a waiting one is not taken for a failure. */
function sideNote(run: RunDetail, row: CompareRow, side: CompareSide): string {
  if (!side.step) return "This run's workflow has no such step.";
  const events = run.events.filter((event) => event.stepId === row.id);
  switch (side.status) {
    case "skipped": {
      const reason = (events.filter((event) => event.type === "skipped").at(-1)?.detail as { reason?: string } | undefined)?.reason;
      return `Skipped, this is not a failure.${reason ? ` Reason: ${reason}` : ""}`;
    }
    case "waiting_gate": return "Waits for a decision, this is not a failure.";
    case "failed": return `Failed: ${side.state?.failure?.reason ?? "no reason recorded"}`;
    case "succeeded": return "Done.";
    case "running": return "Is being worked on.";
    case "ready": return "Handed out, no answer yet.";
    case "stopped": return "The run ended before this step did.";
    default: return LIVE.has(run.displayStatus) ? "Has not started yet." : "Never started.";
  }
}

function Side({ run, row, side, onOpenRun }: { run: RunDetail; row: CompareRow; side: CompareSide; onOpenRun?: RunCompareProps["onOpenRun"] }) {
  const timing = stepTiming(row.id, side.state, run.events);
  return (
    <section className="sui-compare-side" data-run={run.id} aria-label={`${row.id} in run ${run.id.slice(0, 8)}`}>
      <div className="sui-bar">
        <span className="sui-mono sui-strong">{run.id.slice(0, 8)}</span>
        {side.status && <StatusPill status={side.status} kind="step" />}
        {side.step && onOpenRun && <button type="button" className="sui-btn sui-btn-ghost sui-push" onClick={() => onOpenRun(run.id, row.id)}>open this step</button>}
      </div>
      <p className={side.status === "failed" ? "sui-callout sui-callout-bad" : "sui-callout"}>{sideNote(run, row, side)}</p>
      {side.step && (
        <dl className="sui-facts">
          <dt>started</dt><dd>{clockTime(timing.startedAt)}</dd>
          <dt>duration</dt><dd>{formatDuration(timing.durationMs)}</dd>
          <dt>attempts</dt><dd>{side.state?.attempts.length ?? 0}</dd>
          <dt>spent</dt><dd>{money(side.state?.spent)}</dd>
        </dl>
      )}
      {side.step && (side.state?.output !== undefined ? (
        <details className="sui-section" open>
          <summary className="sui-micro">output</summary>
          <Json value={side.state.output} />
        </details>
      ) : <div className="sui-muted sui-pad">No output stored.</div>)}
    </section>
  );
}

/** Two runs beside each other, step by step: where they first differ, how each step ended, and what each one gave back. */
export function RunCompare({ runId, otherId, stepId, onSelectStep, onOpenRun, pollMs = 5000 }: RunCompareProps) {
  const [own, setOwn] = useState<string | null>(null);
  const { data, error, loading, reload } = useLoad((client) => Promise.all([client.getRun(runId), client.getRun(otherId)]), [runId, otherId], pollMs);
  const back = onOpenRun && <button type="button" className="sui-btn sui-btn-ghost" onClick={() => onOpenRun(runId)}>← back to run {runId.slice(0, 8)}</button>;
  if (!data) return <div className="sui-root sui-screen" data-screen="run-compare"><ErrorLine error={error} onRetry={reload} busy={loading} />{!error && <Spinner />}</div>;
  const [left, right] = data;
  if (!left || !right) {
    return (
      <div className="sui-root sui-screen" data-screen="run-compare">
        <Empty title="not found">No run with id {left ? otherId : runId}.</Empty>
        <div className="sui-center">{back}</div>
      </div>
    );
  }
  const rows = compareRuns(left, right);
  const first = firstDifference(rows);
  const turn = firstTurn(rows);
  const select = (id: string) => { setOwn(id); onSelectStep?.(id); };
  const wanted = stepId ?? own;
  const row = rows.find((candidate) => candidate.id === wanted) ?? turn ?? first ?? rows[0];
  const sameText = left.workflowVersion && right.workflowVersion ? left.workflowVersion === right.workflowVersion : null;
  const jump = (label: string, target: CompareRow) => (
    <button type="button" className="sui-btn" onClick={() => select(target.id)}>{label}: {target.id}, {DIFFERENCE[target.difference!]}</button>
  );

  return (
    <div className="sui-root sui-screen sui-compare" data-screen="run-compare">
      <div className="sui-bar">
        {back}
        <span className="sui-strong">Compare runs</span>
        <span className="sui-mono sui-muted">{left.flowName === right.flowName ? left.flowName : `${left.flowName} and ${right.flowName}`}</span>
        <span className="sui-muted" data-testid="compare-version">
          {sameText === null ? "whether both used the same workflow text is unknown" : sameText ? "same workflow version" : "the workflow was changed between these runs"}
        </span>
      </div>
      <ErrorLine error={error} onRetry={reload} busy={loading} />
      <div className="sui-bar" data-testid="compare-first">
        {!first && <span>No step differs.</span>}
        {first && jump("First difference", first)}
        {turn && turn !== first && jump("First other outcome", turn)}
      </div>
      <div className="sui-compare-body">
        <div className="sui-compare-steps" role="table" aria-label="steps of both runs">
          <div className="sui-compare-row sui-compare-head" role="row">
            <span role="columnheader" className="sui-micro">step</span>
            {[left, right].map((run) => (
              <span role="columnheader" key={run.id}>
                {onOpenRun
                  ? <button type="button" className="sui-link sui-mono sui-strong" onClick={() => onOpenRun(run.id)} title="open this run">{run.id.slice(0, 8)}</button>
                  : <CopyText value={run.id}>{run.id.slice(0, 8)}</CopyText>}
                <StatusPill status={run.displayStatus} />
                <small className="sui-muted">started {relativeTime(run.startedAt)}{!run.projectShown && <> · {projectText(run.project)}</>}</small>
              </span>
            ))}
          </div>
          {rows.map((entry) => (
            <div
              key={entry.id}
              role="row"
              className="sui-compare-row"
              data-compare-step={entry.id}
              data-difference={entry.difference ?? "none"}
              data-first={entry === first || undefined}
              aria-current={entry === row || undefined}
              onClick={() => select(entry.id)}
            >
              <span role="cell">
                <button type="button" className="sui-link sui-mono" aria-pressed={entry === row} onClick={(event) => { event.stopPropagation(); select(entry.id); }}>{entry.id}</button>
                {entry.difference && <small className="sui-compare-mark">{entry === first ? "first difference · " : ""}{DIFFERENCE[entry.difference]}</small>}
              </span>
              {[entry.left, entry.right].map((side, index) => (
                <span role="cell" key={index}>{side.status ? <StatusPill status={side.status} kind="step" /> : <span className="sui-muted">not in this run</span>}</span>
              ))}
            </div>
          ))}
        </div>
        {row && (
          <div className="sui-compare-sides" data-testid="compare-step">
            <div className="sui-strong sui-pad">{row.id}{row.difference ? `: ${DIFFERENCE[row.difference]}` : ": the same in both"}</div>
            <Side run={left} row={row} side={row.left} onOpenRun={onOpenRun} />
            <Side run={right} row={row} side={row.right} onOpenRun={onOpenRun} />
          </div>
        )}
      </div>
    </div>
  );
}

/** Chooses the other run: only runs of the same workflow, newest first. The list is read when somebody asks for it. */
export function CompareWith({ run, onCompare }: { run: RunSummary; onCompare: (otherId: string) => void }) {
  const [open, setOpen] = useState(false);
  if (!open) return <button type="button" className="sui-btn sui-btn-ghost" onClick={() => setOpen(true)}>compare with another run</button>;
  return <OtherRuns run={run} onCompare={onCompare} onClose={() => setOpen(false)} />;
}

function OtherRuns({ run, onCompare, onClose }: { run: RunSummary; onCompare: (otherId: string) => void; onClose: () => void }) {
  const { data, error, loading, reload } = useLoad((client) => client.listRuns(), []);
  if (error) return <ErrorLine error={error} onRetry={reload} busy={loading} />;
  if (!data) return <span className="sui-muted">reading runs</span>;
  const others = data
    .filter((other) => other.id !== run.id && other.flowName === run.flowName && other.displayStatus !== "unreadable")
    .sort((a, b) => (Date.parse(b.startedAt ?? "") || 0) - (Date.parse(a.startedAt ?? "") || 0));
  if (others.length === 0) return <span className="sui-muted" role="status">No other run of this workflow is stored.</span>;
  return (
    <span className="sui-compare-pick">
      <select className="sui-input" aria-label="compare with" defaultValue="" onChange={(event) => event.target.value && onCompare(event.target.value)}>
        <option value="">compare with…</option>
        {others.map((other) => (
          <option key={other.id} value={other.id}>
            {other.id.slice(0, 8)} · {runTone(other.displayStatus).label} · {relativeTime(other.startedAt)}{other.projectShown ? "" : ` · ${projectText(other.project)}`}
          </option>
        ))}
      </select>
      <button type="button" className="sui-btn sui-btn-ghost" aria-label="close" onClick={onClose}>×</button>
    </span>
  );
}
