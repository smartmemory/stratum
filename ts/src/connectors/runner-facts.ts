/**
 * Which runner, account, model and tools a step will use, and after a run which it really used
 * (Compose acceptance row B-RC).
 *
 * Looking it up reads settings only: nothing is started, no model is called, no sign-in file is opened.
 *
 * Secrets are kept out by an allowlist per field, not by hunting for them: a value that is not
 * recognisably a name of its kind becomes "unknown" with a fixed reason. No path, no message of a
 * thrown error and no free text of a caller is ever passed on. Variables are named, never read out.
 */

// ── 1. Imports ──────────────────────────────────────────────────────────────
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { DEFAULT_SANDBOX_POLICY, loadStratumConfig, type ConfigLayer, type SandboxPolicy, type SandboxPolicyKey } from "../config/index.js";
import { catalog } from "../config/models.js";
import { AGENT_TYPES, CODEX_REASONING_EFFORTS, modelIdentity, type AgentType } from "./base.js";
import { resolveCodexModel, resolveCodexTransport } from "./codex.js";
import { devinModelIds, resolveDevinModel } from "./devin-model.js";
import { readWriteProtection, type WriteProtection } from "./protected-work.js";

// ── 2. Types ────────────────────────────────────────────────────────────────
export const RUNNER_FACT_KEYS = ["runner", "account", "protocol", "model", "effort", "tools", "access", "network", "approval"] as const;
export type RunnerFactKey = (typeof RUNNER_FACT_KEYS)[number];

/** Who set a value. The config layers, plus where a caller such as Compose took a step's setting from. */
export type FactLayer = ConfigLayer | "flow" | "profile" | "run" | "started" | "reported";

export interface KnownFact {
  value: string | string[];
  /** Tools taken away from `value`. */
  without?: string[];
  /** What it would be if nothing set it. Absent when it is the default itself or there is none. */
  default?: string;
  from: { layer: FactLayer; source: string };
}
export interface UnknownFact { value: "unknown"; reason: string }
export type RunnerFact = KnownFact | UnknownFact;
export type RunnerFacts = { [K in RunnerFactKey]: RunnerFact } & { lookedUpAt: string };

/** What a run record holds: what was planned right before the start, next to what was really used. */
export interface RunnerRecord {
  planned: RunnerFacts;
  used: RunnerFacts;
  /** Present only when the run went ahead without STRATUM_PROTECTED_ROOTS keeping the agent out. */
  writeProtection?: WriteProtection;
}

/** Settings a caller may say it took from elsewhere. Only these words are accepted. */
export type SettingOrigin = "flow" | "profile" | "run" | "default";
export interface RunnerFactsRequest {
  agent: string;
  cwd?: string;
  model?: string;
  effort?: string;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  /** The caller hands Claude exactly `allowedTools`; Stratum's own route adds ToolSearch. */
  exactTools?: boolean;
  isolated?: boolean;
  sandboxMode?: SandboxPolicy["filesystemMode"];
  networkAccess?: boolean;
  writableRoots?: readonly string[];
  approvalPolicy?: SandboxPolicy["approvalPolicy"];
  /** A run that can be cancelled starts Codex as a program of its own. */
  ownProcessGroup?: boolean;
  from?: { runner?: SettingOrigin; model?: SettingOrigin; effort?: SettingOrigin; tools?: SettingOrigin; access?: SettingOrigin };
  env?: NodeJS.ProcessEnv;
}

/** What a runner itself said about the run. Absent: it said nothing. */
export interface RunnerObservation { model?: string; tools?: readonly unknown[]; keySource?: string }

// ── 3. Words and allowlists ─────────────────────────────────────────────────
const SOURCES: Readonly<Record<Exclude<FactLayer, "env">, string>> = {
  default: "Stratum's default",
  user: "your Stratum settings",
  project: "the project's stratum.toml",
  dispatch: "the program that starts the step",
  enforced: "fixed by this runner",
  flow: "this step in the flow",
  profile: "the flow's saved agent profile",
  run: "chosen when the flow was started",
  started: "what the runner was started with",
  reported: "reported by the runner",
};

const REASON = {
  notRecorded: "Nobody recorded it.",
  runner: "This runner is not one Stratum knows.",
  account: "The name of this account does not look like a plain name, so it is not shown.",
  accountHidden: "This runner keeps its own sign-in, and Stratum does not open it.",
  settings: "The settings for this step could not be read, so the step would not start.",
  modelNotAccepted: "This runner does not accept the chosen model, so the step would not start.",
  modelName: "The chosen model has a name Stratum does not know, so it is not shown.",
  modelSilentClaude: "Claude did not say which model answered.",
  modelSilent: "This runner does not say which model answered.",
  effort: "No effort is set. The runner uses its own, and Stratum cannot read it.",
  effortName: "The chosen effort is not one Stratum knows.",
  toolsNone: "This runner has no list of tools. File access and network limit what it can do.",
  toolsSilent: "Claude did not say which tools it had.",
  toolNames: "A tool has a name that does not look like a plain name, so the list is not shown.",
  claudeAccess: "Claude has no fixed limit for files. Its tools and permission rules decide.",
  claudeNetwork: "Claude has no fixed limit for the network. Its tools and permission rules decide.",
} as const;
const REASONS: ReadonlySet<string> = new Set(Object.values(REASON));

const PROTOCOL = { claude: "Claude Agent SDK", codexSdk: "Codex SDK", codexExec: "Codex command line", devin: "Devin command line" } as const;
const PROTOCOLS: ReadonlySet<string> = new Set(Object.values(PROTOCOL));
const EFFORTS: ReadonlySet<string> = new Set([...CODEX_REASONING_EFFORTS, "max", "none", "off"]);
const ALL_TOOLS = "all Claude Code tools";
const NO_TOOLS = "no tools";
const DEFAULT_ACCOUNT = "default sign-in on this computer";
const READ_ONLY = "may only read files";
const WORK_FOLDER = "may change files in its work folder";
const FULL_ACCESS = "may change files anywhere on this computer";
const APPROVAL: Readonly<Record<SandboxPolicy["approvalPolicy"], string>> = {
  never: "never asks",
  "on-request": "asks when it wants more access",
  "on-failure": "asks after something was refused",
  untrusted: "asks before anything that is not known to be safe",
};
const CLAUDE_APPROVAL = "changes files without asking, permission rules decide the rest";
const CLAUDE_NO_ASK = "never asks, everything else is refused";
const APPROVALS: ReadonlySet<string> = new Set([...Object.values(APPROVAL), CLAUDE_APPROVAL, CLAUDE_NO_ASK]);

/** Token variables each runner takes, first match wins. NAMES only: the value is never kept. */
const TOKEN_VARS: Readonly<Record<AgentType, readonly string[]>> = {
  claude: ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  // Not OPENAI_API_KEY: a signed-in Codex does not use it, so naming it could be wrong.
  codex: ["CODEX_API_KEY"],
  devin: [],
};
const HOME_VAR: Readonly<Record<AgentType, string | undefined>> = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", devin: undefined };
const DEFAULT_HOME: Readonly<Record<AgentType, string | undefined>> = { claude: ".claude", codex: ".codex", devin: undefined };
const TOKEN_ACCOUNTS = new Map(Object.values(TOKEN_VARS).flat().map((name) => [name, `sign-in from ${name}`]));
const KEY_SOURCES: Readonly<Record<string, string>> = {
  user: "API key from your Claude settings",
  project: "API key from the project",
  org: "API key of the organisation",
  temporary: "temporary API key",
  apiKeyHelper: "API key from a helper program",
};
const ACCOUNT_WORDS: ReadonlySet<string> = new Set([DEFAULT_ACCOUNT, ...TOKEN_ACCOUNTS.values(), ...Object.values(KEY_SOURCES)]);
/** Every variable that can decide a fact. Another name is never passed on. */
const ENV_NAMES: ReadonlySet<string> = new Set([
  "CLAUDE_MODEL", "CODEX_MODEL", "STRATUM_CODEX_TRANSPORT", "CLAUDE_CONFIG_DIR", "CODEX_HOME", ...TOKEN_ACCOUNTS.keys(),
  "STRATUM_CODEX_SANDBOX_MODE", "STRATUM_CODEX_NETWORK_ACCESS", "STRATUM_CODEX_WRITABLE_ROOTS", "STRATUM_CODEX_APPROVAL_POLICY",
]);

/** Shapes of keys, tokens and long random strings, anywhere in a name. */
const KEY_SHAPE = /(?:^|[^a-z])(?:sk|pk|rk)[-_]|gh[pousr]_|github_pat|xox[a-z]-|akia[a-z0-9]{8}|aiza|eyj[a-z0-9]|bearer|secret|passw|[a-f0-9]{16,}|[a-z0-9]{40,}|@/i;
const looksSafe = (text: string): boolean => !KEY_SHAPE.test(text);

// ── 4. Checks of one value ──────────────────────────────────────────────────
function accountName(raw: string): string | undefined {
  const name = raw.replace(/^\./, "");
  const digits = name.replace(/[^0-9]/g, "").length;
  return /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(name) && digits <= 4 && looksSafe(name) ? name : undefined;
}

const KNOWN_MODELS: ReadonlySet<string> = new Set([
  ...catalog.models.claude, ...Object.keys(catalog.pricing.codex), ...Object.keys(catalog.pricing.devin), ...devinModelIds(),
  "opus", "sonnet", "haiku", "opusplan",
]);
function modelName(raw: string): string | undefined {
  const plain = raw.replace(/\[1m\]$/, "");
  if (KNOWN_MODELS.has(plain)) return raw;
  return /^claude-[a-z]{3,10}(?:-\d{1,2}){1,2}(?:-20\d{6})?$/.test(plain) || /^claude-\d(?:-\d)?-[a-z]{3,10}(?:-20\d{6})?$/.test(plain) ? raw : undefined;
}

/** "Bash(git log *)" says what one rule allows; only its name and "limited" are kept. */
function toolName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const at = raw.indexOf("(");
  const name = at < 0 ? raw : raw.slice(0, at);
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(name) || !looksSafe(name)) return undefined;
  return at < 0 ? name : `${name} (limited)`;
}
function toolNames(raw: readonly unknown[]): string[] | undefined {
  if (raw.length > 500) return undefined;
  const names = raw.map(toolName);
  return names.includes(undefined) ? undefined : [...new Set(names as string[])];
}

function accessWords(policy: Pick<SandboxPolicy, "filesystemMode" | "writableRoots">): string {
  if (policy.filesystemMode === "read-only") return READ_ONLY;
  if (policy.filesystemMode === "danger-full-access") return FULL_ACCESS;
  const extra = policy.writableRoots.length;
  return extra === 0 ? WORK_FOLDER : `${WORK_FOLDER} and ${extra} more`;
}

// ── 5. Building one fact ────────────────────────────────────────────────────
const unknown = (reason: string): UnknownFact => ({ value: "unknown", reason });
type Origin = { layer: FactLayer; source: string };
const origin = (layer: Exclude<FactLayer, "env">): Origin => ({ layer, source: SOURCES[layer] });
const fromEnv = (name: string): Origin => ({ layer: "env", source: name });
function known(value: string | string[], from: Origin, fallback?: string): KnownFact {
  return { value, ...(fallback !== undefined && fallback !== value ? { default: fallback } : {}), from };
}

function accountFact(agent: AgentType, env: NodeJS.ProcessEnv): RunnerFact {
  if (agent === "devin") return unknown(REASON.accountHidden);
  const token = TOKEN_VARS[agent].find((name) => env[name]);
  if (token !== undefined) return known(TOKEN_ACCOUNTS.get(token)!, fromEnv(token), DEFAULT_ACCOUNT);
  const variable = HOME_VAR[agent]!;
  const home = env[variable];
  if (!home || resolve(home) === resolve(env.HOME || homedir(), DEFAULT_HOME[agent]!)) return known(DEFAULT_ACCOUNT, origin("default"));
  const name = accountName(basename(resolve(home)));
  return name === undefined ? unknown(REASON.account) : known(name, fromEnv(variable), DEFAULT_ACCOUNT);
}

function protocolFact(request: RunnerFactsRequest, agent: AgentType, env: NodeJS.ProcessEnv): RunnerFact {
  if (agent === "claude") return known(PROTOCOL.claude, origin("enforced"));
  if (agent === "devin") return known(PROTOCOL.devin, origin("enforced"));
  if (request.ownProcessGroup === true) return known(PROTOCOL.codexExec, origin("dispatch"), PROTOCOL.codexSdk);
  try {
    const words = resolveCodexTransport(env) === "exec" ? PROTOCOL.codexExec : PROTOCOL.codexSdk;
    return known(words, env.STRATUM_CODEX_TRANSPORT ? fromEnv("STRATUM_CODEX_TRANSPORT") : origin("default"), PROTOCOL.codexSdk);
  } catch {
    return unknown(REASON.settings);
  }
}

/** The connectors resolve the model the same way: the step's own, the variable, the catalog. */
function modelAndEffort(request: RunnerFactsRequest, agent: AgentType): { model: RunnerFact; effort: RunnerFact } {
  // The connectors read CLAUDE_MODEL and CODEX_MODEL from the process, not from a passed environment.
  const variable = agent === "claude" ? "CLAUDE_MODEL" : agent === "codex" ? "CODEX_MODEL" : undefined;
  const envModel = variable === undefined ? undefined : process.env[variable];
  const modelFrom = request.model !== undefined ? origin(request.from?.model ?? "dispatch")
    : envModel !== undefined ? fromEnv(variable!) : origin("default");
  const effortFrom = request.effort !== undefined ? origin(request.from?.effort ?? "dispatch") : modelFrom;
  let model: string;
  let effort: string | undefined = request.effort;
  let standard: string;
  try {
    if (agent === "claude") {
      standard = catalog.claude.default.model;
      model = request.model ?? envModel ?? standard;
    } else if (agent === "codex") {
      standard = catalog.codex.default.model;
      const identity = modelIdentity(resolveCodexModel(request.model, request.effort));
      model = identity.model;
      effort = identity.effort;
    } else {
      standard = catalog.devin.default.model;
      model = resolveDevinModel(request.model, request.effort);
      effort ??= [...EFFORTS].find((word) => model.endsWith(`-${word}`));
    }
  } catch {
    return { model: unknown(REASON.modelNotAccepted), effort: unknown(REASON.modelNotAccepted) };
  }
  const name = modelName(model);
  return {
    model: name === undefined ? unknown(REASON.modelName) : known(name, modelFrom, standard),
    effort: effort === undefined ? unknown(REASON.effort) : EFFORTS.has(effort) ? known(effort, effortFrom) : unknown(REASON.effortName),
  };
}

function toolsFact(request: RunnerFactsRequest, agent: AgentType): RunnerFact {
  if (agent !== "claude") return unknown(REASON.toolsNone);
  const from = origin(request.from?.tools ?? "dispatch");
  if (request.isolated === true) return known(NO_TOOLS, from, ALL_TOOLS);
  const without = toolNames(request.disallowedTools ?? []);
  if (without === undefined) return unknown(REASON.toolNames);
  const left = without.length > 0 ? { without } : {};
  if (request.allowedTools === undefined) {
    return { ...known(ALL_TOOLS, without.length > 0 ? from : origin("default")), ...left };
  }
  const names = toolNames(request.allowedTools);
  if (names === undefined) return unknown(REASON.toolNames);
  // Same rule as ClaudeConnector: ToolSearch is added unless it is refused.
  if (request.exactTools !== true && !without.includes("ToolSearch") && !names.includes("ToolSearch")) names.push("ToolSearch");
  const allowed = names.filter((name) => !without.includes(name));
  return { ...known(allowed.length > 0 ? allowed : NO_TOOLS, from, ALL_TOOLS), ...left };
}

function limits(request: RunnerFactsRequest, agent: AgentType, env: NodeJS.ProcessEnv): Pick<RunnerFacts, "access" | "network" | "approval"> {
  if (agent === "claude") {
    return {
      access: unknown(REASON.claudeAccess),
      network: unknown(REASON.claudeNetwork),
      approval: known(request.isolated === true ? CLAUDE_NO_ASK : CLAUDE_APPROVAL, origin("enforced")),
    };
  }
  try {
    const config = loadStratumConfig({
      projectRoot: request.cwd ?? process.cwd(),
      agent,
      dispatch: {
        ...(request.sandboxMode !== undefined ? { filesystemMode: request.sandboxMode } : {}),
        ...(request.networkAccess !== undefined ? { networkAccess: request.networkAccess } : {}),
        ...(request.writableRoots !== undefined ? { writableRoots: request.writableRoots } : {}),
        ...(request.approvalPolicy !== undefined ? { approvalPolicy: request.approvalPolicy } : {}),
      },
      env,
    });
    const from = (key: SandboxPolicyKey): Origin => {
      const { layer, source } = config.provenance(key);
      if (layer === "env") return ENV_NAMES.has(source) ? fromEnv(source) : { layer: "env", source: "a setting of this computer" };
      return origin(layer === "dispatch" && key === "filesystemMode" ? request.from?.access ?? "dispatch" : layer);
    };
    return {
      access: known(accessWords(config.sandbox), from("filesystemMode"), accessWords(DEFAULT_SANDBOX_POLICY)),
      network: known(config.sandbox.networkAccess ? "yes" : "no", from("networkAccess"), DEFAULT_SANDBOX_POLICY.networkAccess ? "yes" : "no"),
      approval: known(APPROVAL[config.sandbox.approvalPolicy], from("approvalPolicy"), APPROVAL[DEFAULT_SANDBOX_POLICY.approvalPolicy]),
    };
  } catch {
    // The thrown message quotes the setting it stumbled over, so it stays here.
    return { access: unknown(REASON.settings), network: unknown(REASON.settings), approval: unknown(REASON.settings) };
  }
}

// ── 6. Public API ───────────────────────────────────────────────────────────
function allUnknown(reason: string, lookedUpAt: string): RunnerFacts {
  return { ...Object.fromEntries(RUNNER_FACT_KEYS.map((key) => [key, unknown(reason)])), lookedUpAt } as RunnerFacts;
}

/** What a step with these settings will use. Never throws, starts nothing. */
export function plannedRunnerFacts(request: RunnerFactsRequest, now: Date = new Date()): RunnerFacts {
  const lookedUpAt = now.toISOString();
  if (!(AGENT_TYPES as readonly string[]).includes(request.agent)) return allUnknown(REASON.runner, lookedUpAt);
  const agent = request.agent as AgentType;
  const env = request.env ?? process.env;
  return {
    // A step that names no agent runs on Claude.
    runner: known(agent, origin(request.from?.runner ?? "dispatch"), "claude"),
    account: accountFact(agent, env),
    protocol: protocolFact(request, agent, env),
    ...modelAndEffort(request, agent),
    tools: toolsFact(request, agent),
    ...limits(request, agent, env),
    lookedUpAt,
  };
}

/**
 * What the run really used: what the runner was started with, and what it reported itself. A runner that does not
 * report its model leaves the model unknown; the one it was asked for stays in `planned`.
 */
export function usedRunnerFacts(planned: RunnerFacts, seen: RunnerObservation = {}, now: Date = new Date()): RunnerFacts {
  const started = (fact: RunnerFact): RunnerFact => "reason" in fact ? { ...fact }
    : { value: fact.value, ...(fact.without !== undefined ? { without: fact.without } : {}), from: origin("started") };
  const used = { ...Object.fromEntries(RUNNER_FACT_KEYS.map((key) => [key, started(planned[key])])), lookedUpAt: now.toISOString() } as RunnerFacts;
  const claude = planned.runner.value === "claude";
  const model = seen.model === undefined ? undefined : modelName(seen.model);
  used.model = model !== undefined ? known(model, origin("reported"))
    : unknown(seen.model !== undefined ? REASON.modelName : claude ? REASON.modelSilentClaude : REASON.modelSilent);
  if (claude) {
    const tools = seen.tools === undefined ? undefined : toolNames(seen.tools);
    used.tools = tools !== undefined ? known(tools.length > 0 ? tools : NO_TOOLS, origin("reported"))
      : unknown(seen.tools === undefined ? REASON.toolsSilent : REASON.toolNames);
    const key = seen.keySource !== undefined && Object.hasOwn(KEY_SOURCES, seen.keySource) ? KEY_SOURCES[seen.keySource] : undefined;
    if (key !== undefined) used.account = known(key, origin("reported"));
  }
  return used;
}

// ── 7. Taking a record in from outside ──────────────────────────────────────
const VALUE_OK: Readonly<Record<RunnerFactKey, (value: string) => boolean>> = {
  runner: (value) => (AGENT_TYPES as readonly string[]).includes(value),
  account: (value) => ACCOUNT_WORDS.has(value) || accountName(value) === value,
  protocol: (value) => PROTOCOLS.has(value),
  model: (value) => modelName(value) !== undefined,
  effort: (value) => EFFORTS.has(value),
  tools: (value) => value === ALL_TOOLS || value === NO_TOOLS,
  access: (value) => [READ_ONLY, WORK_FOLDER, FULL_ACCESS].includes(value) || /^may change files in its work folder and \d{1,3} more$/.test(value),
  network: (value) => value === "yes" || value === "no",
  approval: (value) => APPROVALS.has(value),
};
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const cleanTools = (value: unknown): string[] | undefined => Array.isArray(value)
  ? toolNames(value.map((name) => typeof name === "string" ? name.replace(/ \(limited\)$/, "(") : name)) : undefined;

function cleanFact(key: RunnerFactKey, raw: unknown): RunnerFact {
  if (!isObject(raw)) return unknown(REASON.notRecorded);
  if (raw.value === "unknown") return unknown(typeof raw.reason === "string" && REASONS.has(raw.reason) ? raw.reason : REASON.notRecorded);
  const value = key === "tools" && Array.isArray(raw.value) ? cleanTools(raw.value)
    : typeof raw.value === "string" && VALUE_OK[key](raw.value) ? raw.value : undefined;
  const layer = isObject(raw.from) ? raw.from.layer : undefined;
  if (value === undefined || typeof layer !== "string") return unknown(REASON.notRecorded);
  const source = isObject(raw.from) && layer === "env" && ENV_NAMES.has(String(raw.from.source)) ? String(raw.from.source)
    : Object.hasOwn(SOURCES, layer) ? SOURCES[layer as keyof typeof SOURCES] : undefined;
  if (source === undefined) return unknown(REASON.notRecorded);
  const without = key === "tools" ? cleanTools(raw.without) : undefined;
  return {
    value,
    ...(without !== undefined && without.length > 0 ? { without } : {}),
    ...(typeof raw.default === "string" && VALUE_OK[key](raw.default) ? { default: raw.default } : {}),
    from: { layer: layer as FactLayer, source },
  };
}
function cleanFacts(raw: unknown): RunnerFacts {
  const facts = isObject(raw) ? raw : {};
  const at = typeof facts.lookedUpAt === "string" && /^\d{4}-\d\d-\d\dT[\d:.]{8,12}Z$/.test(facts.lookedUpAt) ? facts.lookedUpAt : "";
  return { ...Object.fromEntries(RUNNER_FACT_KEYS.map((key) => [key, cleanFact(key, facts[key])])), lookedUpAt: at } as RunnerFacts;
}

/**
 * A record handed in by a client, rebuilt from the allowlists above, so nothing else can reach the run file.
 * Undefined when there is none: an old client, whose run then shows "unknown".
 */
export function cleanRunnerRecord(raw: unknown): RunnerRecord | undefined {
  if (!isObject(raw)) return undefined;
  const writeProtection = readWriteProtection(raw.writeProtection);
  return { planned: cleanFacts(raw.planned), used: cleanFacts(raw.used), ...(writeProtection !== undefined ? { writeProtection } : {}) };
}
