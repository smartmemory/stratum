import type { RunCaller, RunEvent } from "../data-client";
import { callerText, deliveriesOf } from "../model/deliveries";
import { clockTime } from "../model/timing";
import { CopyText } from "../nav";

/** Who called, and for which of their sessions. */
function Caller({ by }: { by: RunCaller | undefined }) {
  if (!by || by.via === "engine") return <>{callerText(by)}</>;
  return <>{callerText(by)} · session {by.session ? <CopyText value={by.session}>{by.session.slice(0, 8)}</CopyText> : "not named"}</>;
}

const OUTCOME = { taken: "taken over", refused: "not accepted", decided: "decided" };

/** Every time the step was handed out, with the answer that belongs to it: who, when, and what Stratum made of it. */
export function StepCalls({ stepId, events }: { stepId: string; events: RunEvent[] }) {
  const deliveries = deliveriesOf(stepId, events);
  if (deliveries.length === 0) return null;
  return (
    <section className="sui-section" data-testid="step-calls">
      <div className="sui-section-head"><span className="sui-micro">who and when</span><span className="sui-mono sui-muted">{deliveries.length}</span></div>
      {deliveries.map((entry, index) => {
        const own = entry.answeredBy?.via === "engine" && !entry.handedAt;
        return (
          <dl className="sui-facts" key={index} data-delivery={entry.mark ?? "unknown"}>
            {(entry.attempt !== undefined || entry.itemIndex !== undefined) && (
              <><dt>for</dt><dd>{[entry.itemIndex !== undefined ? `item ${entry.itemIndex + 1}` : "", entry.attempt !== undefined ? `attempt ${entry.attempt}` : ""].filter(Boolean).join(", ")}</dd></>
            )}
            {own ? <><dt>worked out</dt><dd>by {callerText(entry.answeredBy)}, nobody was asked</dd></> : (
              <>
                <dt>handed out</dt><dd>{entry.handedAt ? clockTime(entry.handedAt) : "unknown"}</dd>
                {/* A gate waits for anybody: nobody took it when it opened. */}
                {entry.outcome !== "decided" && !(entry.handedAt && !entry.handedBy && entry.mark) && <><dt>on call of</dt><dd><Caller by={entry.handedBy} /></dd></>}
                <dt>delivery</dt><dd>{entry.mark ?? "unknown"}</dd>
                {entry.answeredAt
                  ? <><dt>answered by</dt><dd><Caller by={entry.answeredBy} /></dd></>
                  : <><dt>answered by</dt><dd>no answer yet</dd></>}
              </>
            )}
            {entry.answeredAt && <><dt>confirmed</dt><dd>{clockTime(entry.answeredAt)} · {OUTCOME[entry.outcome ?? "taken"]}{entry.words ? `: ${entry.words}` : ""}</dd></>}
          </dl>
        );
      })}
    </section>
  );
}
