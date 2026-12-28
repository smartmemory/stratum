import type { StratumEngine } from "../../src/engine/engine.js";

/**
 * Plans every run of this engine in `root` (by default the test's own state folder) unless the test names a folder.
 * The engine refuses to start a command or an agent for a run without a project folder; tests about something else
 * need one all the same.
 */
export function inProject(engine: StratumEngine, root = (engine as unknown as { store: { root: string } }).store.root): StratumEngine {
  const plan = engine.plan.bind(engine);
  const flowRunBg = engine.flowRunBg.bind(engine);
  engine.plan = (spec, input, options = {}) => plan(spec, input, { workspaceRoot: root, ...options });
  engine.flowRunBg = (spec, input, options = {}) => flowRunBg(spec, input, { workspaceRoot: root, ...options });
  return engine;
}
