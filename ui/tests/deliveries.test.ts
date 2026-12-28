import { describe, expect, it } from "vitest";
import type { RunCaller, RunEvent } from "../src/data-client";
import { callerText, deliveriesOf } from "../src/model/deliveries";

const claude: RunCaller = { via: "mcp", name: "claude-code", version: "2.1", session: "session-one" };
const compose: RunCaller = { via: "mcp", name: "compose-build", version: "1" };
const own: RunCaller = { via: "engine", name: "stratum" };
const at = (second: number) => `2026-12-24T10:00:0${second}Z`;

describe("handing out and answer of a step", () => {
  it("pairs by the mark, also when the answers come in another order", () => {
    const events: RunEvent[] = [
      { at: at(1), type: "fanout_item_ready", stepId: "fan", detail: { itemIndex: 0 }, by: claude, delivery: "aa" },
      { at: at(2), type: "fanout_item_ready", stepId: "fan", detail: { itemIndex: 1 }, by: claude, delivery: "bb" },
      { at: at(3), type: "fanout_attempt_result", stepId: "fan", detail: { itemIndex: 1, attempt: 1, stage: 0, success: true }, by: compose, delivery: "bb" },
      { at: at(4), type: "result", stepId: "other", detail: { attempt: 1 }, by: claude, delivery: "aa" },
    ];
    expect(deliveriesOf("fan", events)).toEqual([
      { itemIndex: 0, mark: "aa", handedAt: at(1), handedBy: claude },
      { itemIndex: 1, attempt: 1, mark: "bb", handedAt: at(2), handedBy: claude, answeredAt: at(3), answeredBy: compose, outcome: "taken" },
    ]);
  });

  it("keeps a refused answer apart from the next attempt", () => {
    const list = deliveriesOf("work", [
      { at: at(1), type: "ready", stepId: "work", detail: { attempt: 1 }, by: claude, delivery: "aa" },
      { at: at(2), type: "result", stepId: "work", detail: { attempt: 1, failure: { attempt: 1, reason: "check failed" } }, by: claude, delivery: "aa" },
      { at: at(3), type: "ready", stepId: "work", detail: { attempt: 2 }, by: compose, delivery: "bb" },
    ]);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ attempt: 1, outcome: "refused", words: "check failed" });
    expect(list[1]).toEqual({ attempt: 2, mark: "bb", handedAt: at(3), handedBy: compose });
  });

  it("does not give an answer to a handing-out with another mark", () => {
    const list = deliveriesOf("work", [
      { at: at(1), type: "ready", stepId: "work", detail: { attempt: 1 }, by: claude, delivery: "aa" },
      { at: at(2), type: "result", stepId: "work", detail: { attempt: 1 }, by: compose, delivery: "cc" },
    ]);
    expect(list.map((entry) => [entry.mark, entry.handedAt, entry.answeredAt])).toEqual([["aa", at(1), undefined], ["cc", undefined, at(2)]]);
  });

  it("leaves on an old run everything nobody recorded unknown", () => {
    const list = deliveriesOf("work", [
      { at: at(1), type: "ready", stepId: "work", detail: { attempt: 1 } },
      { at: at(2), type: "result", stepId: "work", detail: { attempt: 1 } },
    ]);
    expect(list).toEqual([{ attempt: 1, handedAt: at(1), answeredAt: at(2), outcome: "taken" }]);
    expect(callerText(list[0]!.answeredBy)).toBe("unknown");
  });

  it("gives a marked answer to the one open handing-out from before marks", () => {
    expect(deliveriesOf("work", [
      { at: at(1), type: "ready", stepId: "work", detail: { attempt: 1 } },
      { at: at(2), type: "result", stepId: "work", detail: { attempt: 1 }, by: claude, delivery: "aa" },
      { at: at(3), type: "ready", stepId: "work", detail: { attempt: 2 }, by: claude, delivery: "bb" },
    ])).toEqual([
      { attempt: 1, mark: "aa", handedAt: at(1), answeredAt: at(2), answeredBy: claude, outcome: "taken" },
      { attempt: 2, mark: "bb", handedAt: at(3), handedBy: claude },
    ]);
  });

  it("does not guess between two open handings-out from before marks", () => {
    const rows = (events: RunEvent[]) => deliveriesOf("work", events).map((entry) => [entry.mark, entry.handedAt, entry.answeredAt]);
    expect(rows([
      { at: at(1), type: "ready", stepId: "work" },
      { at: at(2), type: "ready", stepId: "work" },
      { at: at(3), type: "result", stepId: "work", delivery: "aa" },
    ])).toEqual([[undefined, at(1), undefined], [undefined, at(2), undefined], ["aa", undefined, at(3)]]);
    // Each item of a fan-out has its own: one open handing-out per item is no guess.
    expect(rows([
      { at: at(1), type: "fanout_item_ready", stepId: "work", detail: { itemIndex: 0 } },
      { at: at(2), type: "fanout_item_ready", stepId: "work", detail: { itemIndex: 1 } },
      { at: at(3), type: "fanout_attempt_result", stepId: "work", detail: { itemIndex: 1 }, delivery: "aa" },
    ])).toEqual([[undefined, at(1), undefined], ["aa", at(2), at(3)]]);
  });

  it("leaves the unmarked one open when the answer's mark was handed out elsewhere in the log", () => {
    const list = deliveriesOf("work", [
      { at: at(1), type: "ready", stepId: "work" },
      { at: at(2), type: "ready", stepId: "work", delivery: "aa" },
      { at: at(3), type: "result", stepId: "work", delivery: "aa" },
      { at: at(4), type: "result", stepId: "work", delivery: "aa" },
    ]);
    expect(list[0]).toEqual({ handedAt: at(1) });
    expect(list).toHaveLength(3);
  });

  it("says what was decided at a gate", () => {
    expect(deliveriesOf("gate", [
      { at: at(1), type: "gate_waiting", stepId: "gate", delivery: "aa" },
      { at: at(2), type: "gate_resolved", stepId: "gate", detail: { decision: "approve", target: null }, by: { via: "cli", name: "Compose" }, delivery: "aa" },
    ])).toEqual([{ mark: "aa", handedAt: at(1), answeredAt: at(2), answeredBy: { via: "cli", name: "Compose" }, outcome: "decided", words: "approve" }]);
  });

  it("names callers in words and never guesses one", () => {
    expect(callerText(claude)).toBe("Claude Code 2.1");
    expect(callerText(compose)).toBe("Compose 1");
    expect(callerText(own)).toBe("Stratum itself");
    expect(callerText({ via: "cli" })).toBe("a command line that gave no name");
    expect(callerText({ via: "mcp" })).toBe("a program that gave no name");
  });
});
