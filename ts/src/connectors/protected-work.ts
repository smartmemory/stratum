/**
 * STRATUM_PROTECTED_ROOTS: project folders an agent run must not write into.
 *
 * Every start of an agent asks here first. An agent type either has an entry in
 * ENFORCED below or is refused, so a type added later is refused until somebody
 * shows that its own sandbox keeps it out of these folders.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { claudeSettingsCheck, HOOK_SECONDS } from "./claude-settings-check.js";
import { DEVIN_UNPROTECTED_WARNING, devinSwitchPath, readDevinSwitch } from "../config/devin-protection.js";

export const PROTECTED_ROOTS_ENV = "STRATUM_PROTECTED_ROOTS";

/** What the shared check needs to know about a run that is about to start. */
export interface ProtectedRun {
  agent: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  sandboxMode?: string | undefined;
  writableRoots?: readonly string[] | undefined;
  /** The background Codex strategy that talks to `codex app-server`. */
  appServer?: boolean | undefined;
}

export interface ProtectedWork {
  /** The working folder, as the system itself spells it. */
  root: string;
  /** The protected folders, as the system itself spells them. */
  denyWrite: string[];
  /** Present only when the run goes ahead without the protection. */
  writeProtection?: WriteProtection;
}

/** What a run's record says when nothing keeps the agent out of the protected folders.
 *  A run without this field either kept the protection or was not asked to have one. */
export interface WriteProtection {
  readonly status: "off";
  readonly reason: "devin-allowed-in-user-config";
}
const DEVIN_ALLOWED: WriteProtection = Object.freeze({ status: "off", reason: "devin-allowed-in-user-config" });

/** The same fact out of a record or an error, or undefined when it says anything else. */
export function readWriteProtection(raw: unknown): WriteProtection | undefined {
  const { status, reason } = (raw ?? {}) as Partial<WriteProtection>;
  return status === DEVIN_ALLOWED.status && reason === DEVIN_ALLOWED.reason ? DEVIN_ALLOWED : undefined;
}

/** The error to throw about a run that had no protection: it may have written outside its
 *  copy all the same, so the failure says so too. Without the fact the error stays as it is. */
export function withWriteProtection(error: unknown, writeProtection: WriteProtection | undefined): unknown {
  if (writeProtection === undefined) return error;
  if (error instanceof Error && Object.isExtensible(error)) return Object.assign(error, { writeProtection });
  // Something that is no error, or a frozen one, cannot carry the fact itself.
  const known = typeof error === "object" && error !== null ? error : {};
  return Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), known, { writeProtection });
}

// ── Paths ───────────────────────────────────────────────────────────────────

/** Is `path` the folder `root`, or inside it? Both exist and `path` has no links.
 *  Compares the folders themselves, so letter case and a second name for the same
 *  place (/var and /private/var) make no difference. */
export function isInside(root: string, path: string): boolean {
  const wanted = statSync(root, { bigint: true });
  for (let at = path; ; at = dirname(at)) {
    const here = statSync(at, { bigint: true });
    if (here.dev === wanted.dev && here.ino === wanted.ino) return true;
    if (at === dirname(at)) return false;
  }
}

function overlaps(a: string, b: string): boolean {
  return isInside(a, b) || isInside(b, a);
}

/** Real location of a file that may not exist yet: its nearest existing parent,
 *  links followed. Undefined when a link on the way leads nowhere. */
function nearestExisting(cwd: string, name: unknown): string | undefined {
  if (typeof name !== "string" || !name || name.includes("\0")) return undefined;
  let file = resolve(cwd, name);
  try {
    while (!lstatSync(file, { throwIfNoEntry: false })) file = dirname(file);
    return realpathSync.native(file);
  } catch {
    return undefined;
  }
}

/** The temporary folders a build may use. `mktemp` on a Mac asks the system, not TMPDIR.
 *  Every question about them is answered from this one list: what Claude may write, and which
 *  folders must not hold the person's settings. `from` is where a relative TMPDIR starts;
 *  without it such a value is left out, so that Claude is given nothing by it. */
function tempFolders(env: NodeJS.ProcessEnv, from?: string): string[] {
  const names = [env.TMPDIR, tmpdir(), "/tmp"];
  if (process.platform === "darwin") {
    try {
      names.push(execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim());
    } catch { /* TMPDIR and /tmp still stand */ }
  }
  const found = names.map(name => {
    const path = name && (isAbsolute(name) || from !== undefined) ? nearestExisting(from ?? "/", name) : undefined;
    // "/" stands for a folder that does not exist, unless a run asks for it by name.
    return path === "/" && name !== env.TMPDIR ? undefined : path;
  });
  return [...new Set(found.filter((path): path is string => path !== undefined))];
}

// ── Reading the setting ─────────────────────────────────────────────────────

function parseRoots(encoded: string): string[] {
  const wrong = (why: string): Error => new Error(
    `${PROTECTED_ROOTS_ENV} ${why}. It must be a JSON list of absolute folder paths, for example ["/path/to/project"]. Correct it, or remove it to run without protection.`);
  if (!encoded.trim()) throw wrong("is set but empty");
  let input: unknown;
  try { input = JSON.parse(encoded); } catch { throw wrong("is not valid JSON"); }
  if (!Array.isArray(input) || !input.length) throw wrong("does not name any folder");
  if (input.some(path => typeof path !== "string" || !isAbsolute(path))) throw wrong("holds something other than an absolute path");
  return input;
}

function realFolder(path: string, what: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    throw new Error(`${PROTECTED_ROOTS_ENV} is set, but the ${what} ${path} cannot be opened (${(error as NodeJS.ErrnoException).code ?? "unknown reason"}). Correct the path and start again.`);
  }
}

// ── What each agent type can keep ───────────────────────────────────────────

function refuseCodex(run: ProtectedRun, work: ProtectedWork): void {
  if (run.appServer) {
    throw new Error(`${PROTECTED_ROOTS_ENV} is set, and background Codex through app-server cannot keep an agent out of those folders: it has no way to leave out saved Codex rules, which run commands outside the sandbox. Remove STRATUM_CODEX_BG_STRATEGY=app-server to use the exec strategy.`);
  }
  if (run.sandboxMode !== undefined && !["workspace-write", "read-only"].includes(run.sandboxMode)) {
    throw new Error(`${PROTECTED_ROOTS_ENV} is set, and Codex with sandbox mode ${run.sandboxMode} could write into the protected folders. Use workspace-write or read-only.`);
  }
  refuseExtraFolders(run, work, "Codex", "the call, stratum.toml, ~/.stratum/config.toml or STRATUM_CODEX_WRITABLE_ROOTS");
}

function refuseExtraFolders(run: ProtectedRun, work: ProtectedWork, agent: string, sources: string): void {
  for (const extra of run.writableRoots ?? []) {
    const place = nearestExisting(work.root, extra);
    if (place === undefined || !isInside(work.root, place)) {
      throw new Error(`${PROTECTED_ROOTS_ENV} is set, so ${agent} may write only inside its working folder ${work.root}. Remove the extra writable folder ${extra} (from ${sources}).`);
    }
  }
}

/** With the switch on, Devin keeps its own sandbox and every check but the one it cannot pass. */
function refuseDevin(run: ProtectedRun, work: ProtectedWork): void {
  if (run.sandboxMode !== undefined && !["workspace-write", "read-only"].includes(run.sandboxMode)) {
    throw new Error(`${PROTECTED_ROOTS_ENV} is set, and Devin with sandbox mode ${run.sandboxMode} would have no sandbox at all. ${DEVIN_SWITCH_NAME} does not cover that. Use workspace-write or read-only.`);
  }
  // Devin's sandbox reads a relative path from the folder Stratum runs in, and follows a
  // link before "..". This check reads both the other way, so neither spelling is accepted.
  const unclear = run.writableRoots?.find(extra => !isAbsolute(extra) || extra.split("/").includes(".."));
  if (unclear !== undefined) {
    throw new Error(`${PROTECTED_ROOTS_ENV} is set, so Devin needs an extra writable folder as a full path without "..", and ${unclear} is not one.`);
  }
  refuseExtraFolders(run, work, "Devin", "the call, stratum.toml or ~/.stratum/config.toml");
}

const DEVIN_SWITCH_NAME = "allowDevin under [protectedRoots]";

/** Why Devin is not started, and the one place where the person can decide otherwise. */
function devinRefusal(): string | undefined {
  const { on, path, problem } = readDevinSwitch();
  if (on) return undefined;
  return ` To allow Devin anyway, set allowDevin = true under [protectedRoots] in ${path}. ${DEVIN_UNPROTECTED_WARNING}`
    + (problem === undefined ? "" : ` That file could not be followed, so the switch counts as off: ${problem}.`);
}

/** Every place where a write changes what the switch file says: the file, the folder it is in and
 *  the home folder. Each may be a link, and then both ends count. A link that leads nowhere
 *  counts as the place where its target could be made. */
function switchPlaces(file: string): string[] {
  return [file, dirname(file), dirname(dirname(file))].flatMap(name => {
    const place = nearestExisting("/", name);
    if (place !== undefined) return [place];
    try { return [nearestExisting(dirname(name), readlinkSync(name)) ?? []].flat(); } catch { return []; }
  });
}

/** An agent that can write the person's config file could turn the switch on for the next run. */
function refuseReachToSwitch(run: ProtectedRun, root: string): void {
  let file: string;
  try { file = devinSwitchPath(); } catch { return; /* no account folder: the switch is always off */ }
  const places = switchPlaces(file);
  for (const folder of [root, ...tempFolders(run.env, root)]) {
    if (places.some(place => isInside(folder, place))) {
      throw new Error(`${PROTECTED_ROOTS_ENV} is set, and ${run.agent} could write in ${folder}, which holds your own settings ${file}. Give the run a folder that does not contain them.`);
    }
  }
}

/** Agent types whose own sandbox keeps the setting. Devin is absent on purpose: its
 *  Mac sandbox lets a command open an app, and that app writes wherever it likes.
 *  Only the person's own switch lets it start (config/devin-protection.ts). */
const ENFORCED: ReadonlyMap<string, (run: ProtectedRun, work: ProtectedWork) => void> = new Map([
  ["claude", () => {}],
  ["codex", refuseCodex],
]);

/** The one check every start goes through. Undefined when the setting is absent.
 *  Throws, before anything has started, when this run cannot be kept out. */
export function assertProtectedRun(run: ProtectedRun): ProtectedWork | undefined {
  const encoded = run.env[PROTECTED_ROOTS_ENV];
  if (encoded === undefined) return undefined;
  const devinOff = run.agent === "devin" ? devinRefusal() : undefined;
  const allowed = run.agent === "devin" && devinOff === undefined;
  const refuse = allowed ? refuseDevin : ENFORCED.get(run.agent);
  if (refuse === undefined) {
    throw new Error(`${PROTECTED_ROOTS_ENV} is set, and ${run.agent} cannot be kept out of those folders, so it was not started. Use ${[...ENFORCED.keys()].join(" or ")} for this step, or remove the setting to run without protection.${devinOff ?? ""}`);
  }
  const roots = parseRoots(encoded);
  const root = realFolder(run.cwd, "working folder");
  const denyWrite = [...new Set(roots.map(path => realFolder(path, "protected folder")))];
  const clash = denyWrite.find(folder => overlaps(folder, root));
  if (clash !== undefined) {
    throw new Error(`${PROTECTED_ROOTS_ENV} protects ${clash}, and ${run.agent} would work in ${root}, which overlaps it. Give the run its own copy of the project outside that folder.`);
  }
  refuseReachToSwitch(run, root);
  const work = { root, denyWrite, ...(allowed ? { writeProtection: DEVIN_ALLOWED } : {}) };
  refuse(run, work);
  return work;
}

/** Stratum writes its own run records itself, outside every sandbox, so the folder it
 *  writes them to is checked here. The folder may not exist yet. */
export function assertRecordsOutside(work: ProtectedWork, folder: string, what: string): void {
  const place = nearestExisting(process.cwd(), folder);
  const clash = place === undefined ? undefined : work.denyWrite.find(kept => isInside(kept, place));
  if (place !== undefined && clash === undefined) return;
  throw new Error(`${PROTECTED_ROOTS_ENV} is set, but Stratum would write ${what} to ${folder}, which ${place === undefined
    ? "cannot be followed to a real folder" : `lies in the protected folder ${clash}`}. Choose a place outside the project.`);
}

// ── Codex ───────────────────────────────────────────────────────────────────

/** Extra `codex exec` arguments for a protected run. The write roots themselves are
 *  already overridden by codex-policy.ts. Saved rules must go because Codex runs an
 *  "allow" rule's command outside its sandbox. Codex always lets a run write to the
 *  temp folders, so they go only when a protected folder is in one of them. */
export function protectedCodexArgs(args: readonly string[], work: ProtectedWork | undefined, env: NodeJS.ProcessEnv): string[] {
  if (work === undefined) return [...args];
  const reaches = (name: string | undefined): boolean => {
    const folder = name ? nearestExisting(work.root, name) : undefined;
    return folder !== undefined && work.denyWrite.some(root => overlaps(root, folder));
  };
  const extra = ["--ignore-rules"];
  if (reaches(env.TMPDIR)) extra.push("-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true");
  if (reaches("/tmp")) extra.push("-c", "sandbox_workspace_write.exclude_slash_tmp=true");
  // The last argument is "-": the prompt comes from standard input.
  return [...args.slice(0, -1), ...extra, ...args.slice(-1)];
}

// ── Claude ──────────────────────────────────────────────────────────────────

type HookEvent = { hook_event_name?: string; tool_name: string; tool_input: Record<string, unknown> };
const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

/** The original stays readable to build tools. Commands run in Claude's own sandbox;
 *  its file tools run outside that sandbox, so a hook checks each of their targets. */
export function protectedClaudeWork(cwd: string, env: NodeJS.ProcessEnv) {
  const work = assertProtectedRun({ agent: "claude", cwd, env });
  if (!work) return undefined;
  const { root, denyWrite } = work;
  const temp = tempFolders(env).filter(folder => !denyWrite.some(kept => overlaps(kept, folder)));
  const allowed = (input: HookEvent): boolean => {
    const name = input.tool_name === "NotebookEdit" ? input.tool_input?.notebook_path : input.tool_input?.file_path;
    const place = nearestExisting(root, name);
    return place !== undefined && [root, ...temp].some(folder => isInside(folder, place));
  };
  let escaped = "";
  const before = async (input: HookEvent) => {
    if (!EDIT_TOOLS.includes(input.tool_name) || allowed(input)) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
      permissionDecisionReason: `This ${input.tool_name} is outside the private build folder and was not done. Work on the copy in ${root}.` } };
  };
  // A finished edit outside the copy means a write may have happened after all, for
  // example through a link that changed between the check and the write.
  const after = async (input: HookEvent) => {
    if (EDIT_TOOLS.includes(input.tool_name) && !allowed(input)) {
      escaped = `${PROTECTED_ROOTS_ENV} is set, but a ${input.tool_name} by Claude finished outside the private build folder ${root}. Check ${denyWrite.join(", ")} for changes before using this run.`;
    }
    return {};
  };
  const matcher = `^(${EDIT_TOOLS.join("|")})$`;
  const sandbox = claudeSandbox(work, temp);
  const settings = claudeSettingsCheck(sandbox);
  return {
    work,
    /** Use this in place of a direct call of the SDK's `query`: it checks the settings first. */
    start: settings.start,
    options: {
      sandbox,
      // Commands the user listed under excludedCommands leave the sandbox if a
      // permission rule allows them. This rule covers only commands outside the
      // sandbox; with nobody there to answer, Claude refuses them.
      // Commands reach the network through Claude's own proxy, and Node looks at the
      // proxy variables only when told to.
      settings: { permissions: { ask: ["Bash"] }, env: { NODE_USE_ENV_PROXY: env.NODE_USE_ENV_PROXY ?? "1" } },
      hooks: { PreToolUse: [{ matcher, hooks: [before] }, { hooks: [settings.beforeTool], timeout: HOOK_SECONDS }], PostToolUse: [{ matcher, hooks: [after] }] },
    },
    verify() { if (escaped) throw new Error(escaped); settings.verify(); },
  };
}

/** Every switch that would open the sandbox from the user's settings is set here,
 *  because a value given on the call wins. The network is not what is protected. */
function claudeSandbox(work: ProtectedWork, temp: string[]) {
  return {
    enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true,
    allowAppleEvents: false, allowNestedUserNamespaces: false, enableWeakerNestedSandbox: false,
    network: { allowLocalBinding: true, allowedDomains: ["*"], allowAllUnixSockets: false },
    filesystem: { disabled: false, allowWrite: temp, denyWrite: work.denyWrite },
  };
}
