/** `stratum query runners`: what each step will run on. Reads settings only; starts no agent and no model call. */
// ── 1. Imports ──────────────────────────────────────────────────────────────
import { readFile } from "node:fs/promises";
import { parseDocument } from "yaml";
import { plannedRunnerFacts, type RunnerFacts, type RunnerFactsRequest, type SettingOrigin } from "../connectors/runner-facts.js";
import type { Flow, Step } from "../ir/schema.js";
import { validateSpec } from "../ir/validate.js";

// ── 2. Types ────────────────────────────────────────────────────────────────
interface StepAnswer {
  id: string;
  /** Which stage of a fan-out, counted from 0. */
  stage?: number;
  /** Null: no agent runs in this step, `note` says what does. */
  facts: RunnerFacts | null;
  note?: string;
}

// ── 3. A request from a client ──────────────────────────────────────────────
const MAX_STEPS = 500;
const ORIGINS: ReadonlySet<unknown> = new Set<SettingOrigin>(["flow", "profile", "run", "default"]);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === "string");

/** Keeps the settings a lookup understands and drops everything else, `env` included. */
function settings(raw: Record<string, unknown>, cwd: string | undefined): RunnerFactsRequest {
  const text = Object.fromEntries(["model", "effort"].flatMap((key) => typeof raw[key] === "string" ? [[key, raw[key]]] : []));
  const lists = Object.fromEntries(["allowedTools", "disallowedTools"].flatMap((key) => isNames(raw[key]) ? [[key, raw[key]]] : []));
  const flags = Object.fromEntries(["exactTools", "isolated", "ownProcessGroup"].flatMap((key) => typeof raw[key] === "boolean" ? [[key, raw[key]]] : []));
  const from = isObject(raw.from) ? raw.from : {};
  const origins = Object.fromEntries(["runner", "model", "effort", "tools", "access"].flatMap((key) => ORIGINS.has(from[key]) ? [[key, from[key]]] : []));
  const mode = raw.sandboxMode;
  return {
    agent: typeof raw.agent === "string" ? raw.agent : "",
    ...(cwd !== undefined ? { cwd } : {}),
    ...text, ...lists, ...flags,
    ...(mode === "read-only" || mode === "workspace-write" ? { sandboxMode: mode } : {}),
    from: origins,
  };
}

function requestedSteps(text: string, now: Date): StepAnswer[] | undefined {
  let request: unknown;
  // The parser's message quotes the text, so it is not passed on.
  try { request = JSON.parse(text); } catch { return undefined; }
  if (!isObject(request) || !Array.isArray(request.steps) || request.steps.length > MAX_STEPS) return undefined;
  const cwd = typeof request.cwd === "string" ? request.cwd : undefined;
  const steps: StepAnswer[] = [];
  for (const raw of request.steps as unknown[]) {
    if (!isObject(raw) || typeof raw.id !== "string" || !/^[\w./-]{1,200}$/.test(raw.id)) return undefined;
    steps.push({ id: raw.id, facts: plannedRunnerFacts(settings(raw, cwd), now) });
  }
  return steps;
}

// ── 4. A flow file ──────────────────────────────────────────────────────────
function noAgent(step: Step): string {
  if (step.gate !== undefined) return "a person decides here, no agent runs";
  if (step.run !== undefined) return "another flow runs here, its steps have their own agents";
  if (step.evaluate !== undefined) return "a command runs here, no agent";
  return "values are set here, no agent runs";
}

function flowSteps(flow: Flow, now: Date): StepAnswer[] {
  const cwd = process.cwd();
  const facts = (agent: string | undefined, more: Partial<RunnerFactsRequest> = {}): RunnerFacts =>
    plannedRunnerFacts({ agent: agent ?? "claude", cwd, ...more, from: { runner: agent === undefined ? "default" : "flow", access: "flow" } }, now);
  return flow.steps.flatMap((step): StepAnswer[] => {
    if (step.do !== undefined) return [{ id: step.id, facts: facts(step.agent) }];
    const fanout = step.fanout;
    if (fanout === undefined) return [{ id: step.id, facts: null, note: noAgent(step) }];
    // The same limits the engine starts a fan-out with; Claude takes none.
    const sandboxMode = fanout.isolation === "worktree" ? "workspace-write" as const : "read-only" as const;
    return fanout.steps.map((stage, index) => ({
      id: step.id, stage: index, facts: facts(stage.agent, (stage.agent ?? "claude") === "claude" ? {} : { sandboxMode }),
    }));
  });
}

async function specSteps(path: string, name: string | undefined, now: Date): Promise<StepAnswer[] | string> {
  const parsed = parseDocument(await readFile(path, "utf8"), { prettyErrors: false });
  if (parsed.errors.length > 0) return "the flow file is not readable YAML";
  const spec = parsed.toJS() as { flows: { entry: string } & Record<string, unknown> };
  if (!validateSpec(spec).ok) return "the flow file is not valid, see: stratum validate <spec.yaml>";
  const chosen = name ?? spec.flows.entry;
  const flow = chosen !== "entry" && Object.hasOwn(spec.flows, chosen) ? spec.flows[chosen] as Flow : undefined;
  return flow === undefined ? "the flow file has no flow of that name" : flowSteps(flow, now);
}

// ── 5. Public API ───────────────────────────────────────────────────────────
function refuse(message: string): number {
  process.stdout.write(`${JSON.stringify({ error: { code: "INVALID", message } })}\n`);
  process.stderr.write(`stratum query runners: ${message}\n`);
  return 1;
}

/** `stratum query runners '<json>'` for a client's own settings, or `stratum query runners <spec.yaml> [flow]`. */
export async function queryRunnersCommand(args: string[], now: Date = new Date()): Promise<number> {
  const [target, flow] = args;
  if (target === undefined || args.length > 2) {
    process.stderr.write("Usage: stratum query runners <spec.yaml> [flow] | '<json>'\n");
    return 2;
  }
  const json = /^\s*[{[]/.test(target);
  const steps = json ? requestedSteps(target, now) ?? "the request needs steps, each with an id and an agent"
    : await specSteps(target, flow, now).catch(() => "the flow file could not be read");
  if (typeof steps === "string") return refuse(steps);
  process.stdout.write(`${JSON.stringify({ lookedUpAt: now.toISOString(), steps })}\n`);
  return 0;
}
