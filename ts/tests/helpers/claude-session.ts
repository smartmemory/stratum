/** A stand-in Claude session that can be asked for its settings, as the real one can. */
import type { QueryFunction } from "../../src/connectors/claude.js";

export type Settings = Record<string, unknown>;

/** What the real one answers when nobody but the caller has set anything. */
export function followsTheCall(options: Settings | undefined, managed: Settings = {}): Settings {
  return { effective: { sandbox: options?.sandbox }, sources: [{ source: "flagSettings", settings: {} }, { source: "policySettings", settings: managed }] };
}

export function askable(query: QueryFunction, answer: (options: Settings | undefined) => unknown = options => followsTheCall(options)): QueryFunction {
  return call => Object.assign(query(call), { getSettings: async () => answer(call.options), close: () => {} });
}
