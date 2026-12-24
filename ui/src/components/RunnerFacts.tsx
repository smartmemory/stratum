import type { AttemptView, RunnerFact, RunnerFacts } from "../data-client";
import { clockTime } from "../model/timing";

const ROWS: Array<[keyof Omit<RunnerFacts, "lookedUpAt">, string]> = [
  ["runner", "runner"], ["account", "account"], ["protocol", "started through"], ["model", "model"], ["effort", "effort"],
  ["tools", "tools"], ["access", "files"], ["network", "network"], ["approval", "approval"],
];
const words = (value: string | string[]) => (Array.isArray(value) ? value.join(", ") : value);

function Fact({ fact, planned }: { fact: RunnerFact | undefined; planned?: boolean }) {
  if (fact === undefined) return <>unknown</>;
  const note = "reason" in fact ? fact.reason
    : `${fact.from.source}${planned && fact.default !== undefined ? `, otherwise ${words(fact.default)}` : ""}`;
  return <>{words(fact.value)}{"without" in fact && fact.without?.length ? `, without ${fact.without.join(", ")}` : ""}<small className="sui-muted">{note}</small></>;
}

/** What one attempt was going to run on, next to what it really ran on. */
export function RunnerFactsView({ attempt }: { attempt: AttemptView }) {
  const record = attempt.runner;
  if (record === undefined) {
    return <p className="sui-muted sui-pad" data-testid="runner-facts">unknown. Nobody recorded the runner, account, tools or limits of this attempt.</p>;
  }
  return (
    <div data-testid="runner-facts">
      <table className="sui-table sui-runner" aria-label={`what attempt ${attempt.attempt} ran on`}>
        <thead><tr><th aria-label="what" /><th>planned</th><th>used</th></tr></thead>
        <tbody>
          {ROWS.map(([key, label]) => (
            <tr key={key}>
              <th scope="row">{label}</th>
              <td><Fact fact={record.planned[key]} planned /></td>
              <td><Fact fact={record.used[key]} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="sui-muted sui-pad">looked up {clockTime(record.planned.lookedUpAt || null)}, before the start</p>
    </div>
  );
}
