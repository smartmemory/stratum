import type { RunCaller, RunEvent } from "../data-client";

/**
 * One handing-out of a step (or of one item of it) and the answer to it, read from the run's own log. An answer belongs
 * to the handing-out that carries its mark. Older runs have no marks: there the answer belongs to the last one still open,
 * and who called stays unknown. A step handed out before marks and answered with one is the only open handing-out without
 * a mark; with several of them nothing is guessed.
 */
export interface Delivery {
  attempt?: number;
  itemIndex?: number;
  /** Missing: nobody recorded it. */
  mark?: string;
  handedAt?: string;
  handedBy?: RunCaller;
  answeredAt?: string;
  answeredBy?: RunCaller;
  /** What the engine made of the answer. */
  outcome?: "taken" | "refused" | "decided";
  /** Why it was refused, or what was decided. */
  words?: string;
}

const HANDED = new Set(["ready", "gate_waiting", "fanout_item_ready"]);
const ANSWERED = new Set(["result", "gate_resolved", "fanout_attempt_result"]);

interface Detail { attempt?: number; itemIndex?: number; success?: boolean; failure?: { reason?: string }; decision?: string }

export function deliveriesOf(stepId: string, events: RunEvent[]): Delivery[] {
  const out: Delivery[] = [];
  for (const event of events) {
    if (event.stepId !== stepId) continue;
    const detail = (typeof event.detail === "object" && event.detail !== null ? event.detail : {}) as Detail;
    if (HANDED.has(event.type)) {
      out.push({
        handedAt: event.at,
        ...(detail.attempt !== undefined ? { attempt: detail.attempt } : {}),
        ...(detail.itemIndex !== undefined ? { itemIndex: detail.itemIndex } : {}),
        ...(event.delivery ? { mark: event.delivery } : {}),
        ...(event.by ? { handedBy: event.by } : {}),
      });
    } else if (ANSWERED.has(event.type)) {
      const open = out.filter((entry) => entry.answeredAt === undefined && entry.itemIndex === detail.itemIndex);
      const unmarked = open.filter((entry) => !entry.mark);
      const known = event.delivery !== undefined && out.some((entry) => entry.mark === event.delivery);
      const match = !event.delivery ? unmarked.at(-1)
        : known ? open.find((entry) => entry.mark === event.delivery) : unmarked.length === 1 ? unmarked[0] : undefined;
      const entry = match ?? {};
      if (!match) out.push(entry);
      entry.answeredAt = event.at;
      if (event.by) entry.answeredBy = event.by;
      if (event.delivery) entry.mark = event.delivery;
      if (detail.attempt !== undefined) entry.attempt = detail.attempt;
      if (detail.itemIndex !== undefined) entry.itemIndex = detail.itemIndex;
      const reason = detail.failure?.reason;
      if (event.type === "gate_resolved") { entry.outcome = "decided"; if (detail.decision) entry.words = detail.decision; }
      else { entry.outcome = detail.failure || detail.success === false ? "refused" : "taken"; if (reason) entry.words = reason; }
    }
  }
  return out;
}

const PROGRAMS: Record<string, string> = { "claude-code": "Claude Code", "codex-mcp-client": "Codex", "compose-build": "Compose", stratum: "Stratum itself" };

/** A caller in words. Not recorded is "unknown"; recorded without a name says how the call came in. */
export function callerText(caller: RunCaller | undefined): string {
  if (!caller) return "unknown";
  if (!caller.name) return caller.via === "cli" ? "a command line that gave no name" : "a program that gave no name";
  return `${PROGRAMS[caller.name] ?? caller.name}${caller.version ? ` ${caller.version}` : ""}`;
}
