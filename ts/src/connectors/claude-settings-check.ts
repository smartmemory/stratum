/**
 * Before a protected Claude run, and before each tool it uses: which settings does this
 * Claude really follow?
 *
 * Settings from an administrator win over the ones Stratum passes with a run, and may
 * switch the sandbox off without a word. They come from files, a drop-in folder, system
 * preferences, a helper program or the server. So the started Claude is asked for its
 * merged settings. That needs no model call, and the work is sent only afterwards.
 */
import { PROTECTED_ROOTS_ENV } from "./protected-work.js";

type Values = Record<string, unknown>;
type Session = AsyncIterable<unknown> & { getSettings?: () => Promise<unknown>; close?: () => void };
export interface ClaudeCall { prompt: string; options: Values }
export type StartClaude = (call: { prompt: AsyncIterable<unknown>; options: Values }) => AsyncIterable<unknown>;

const isValues = (value: unknown): value is Values => typeof value === "object" && value !== null && !Array.isArray(value);

function at(settings: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => isValues(value) ? value[key] : undefined, settings);
}

/** How long the started Claude may take to answer. The first answer took 0.4 to 1.3 seconds on
 *  a Mac, so this leaves a busy machine more than twenty times that. */
export const SETTINGS_MS = 30_000;
/** Claude's own limit for the hook that asks. Safety does not rest on it: whoever gives up first,
 *  the session is stopped (`stop` below). */
export const HOOK_SECONDS = 60;

/** The on and off switches of the sandbox. The other values we pass only make work easier. */
const SWITCHES = [
  "sandbox.enabled", "sandbox.failIfUnavailable", "sandbox.allowUnsandboxedCommands", "sandbox.allowAppleEvents",
  "sandbox.allowNestedUserNamespaces", "sandbox.enableWeakerNestedSandbox", "sandbox.network.allowAllUnixSockets",
  "sandbox.filesystem.disabled",
];

/** The setting that takes the protection away, in words, or undefined when it stands. */
export function whatOpensSandbox(answer: unknown, sandbox: Values): string | undefined {
  const effective = at(answer, "effective"), sources = at(answer, "sources");
  if (!isValues(effective) || !Array.isArray(sources)) return "Claude did not say which settings it follows";
  const managed = sources.find(source => at(source, "source") === "policySettings");
  const named = (path: string): string => at(managed, `settings.${path}`) === undefined
    ? `the setting ${path}` : `the managed setting ${path} (set by the administrator of this computer or account)`;
  const changed = SWITCHES.find(path => at(effective, path) !== at({ sandbox }, path));
  if (changed !== undefined) return `${named(changed)} is ${JSON.stringify(at(effective, changed)) ?? "missing"}`;
  const kept = at(effective, "sandbox.filesystem.denyWrite");
  const folders = at({ sandbox }, "sandbox.filesystem.denyWrite") as string[];
  if (!Array.isArray(kept) || folders.some(folder => !kept.includes(folder))) {
    return `${named("sandbox.filesystem.denyWrite")} leaves out a protected folder`;
  }
  // Our own rule keeps excluded commands from running, and this setting drops our rule.
  const excluded = at(effective, "sandbox.excludedCommands");
  if (Array.isArray(excluded) && excluded.length > 0 && at(managed, "settings.allowManagedPermissionRulesOnly") === true) {
    return `${named("allowManagedPermissionRulesOnly")} lets the commands under sandbox.excludedCommands run outside the sandbox`;
  }
  return undefined;
}

/** One helper serves one start. Only "checked" lets a tool go ahead or a run count. */
type State = "never started" | "checking" | "checked" | "failed";

export function claudeSettingsCheck(sandbox: Values) {
  let state: State = "never started";
  /** Why the run does not count, for every state but "checked". */
  let failure = `${PROTECTED_ROOTS_ENV} is set, but the host started Claude without protection.start, so nobody asked whether Claude is kept out of those folders.`;
  let session: Session | undefined;
  let controller: AbortController | undefined;
  let stopped: Error | undefined;
  const is = (wanted: State): boolean => state === wanted;
  const fail = (why: string): void => { state = "failed"; failure = why; };
  const notCounted = (): Error => new Error(`${failure} Check them for changes before using this run.`);

  /** Undefined only when Claude answered in time, nobody took the question back, and the answer is fine. */
  async function problem(signal: AbortSignal | undefined, cancelled: string): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    let onAbort = (): void => {};
    try {
      if (session?.getSettings === undefined) return "Claude cannot be asked which settings it follows";
      if (session.close === undefined && controller === undefined) return "Claude could not be stopped if its settings changed";
      const late = new Promise<never>((_answer, refuse) => {
        timer = setTimeout(() => refuse(new Error(`Claude gave no answer within ${SETTINGS_MS / 1000} seconds`)), SETTINGS_MS);
        onAbort = () => refuse(new Error(cancelled));
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (signal?.aborted) return cancelled;
      const why = whatOpensSandbox(await Promise.race([session.getSettings(), late]), sandbox);
      return why ?? (signal?.aborted ? cancelled : undefined);
    } catch (error) {
      return `Claude's settings could not be read: ${(error instanceof Error ? error.message : String(error)).slice(0, 400)}`;
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
  }

  /** Ends the session, because Claude may go ahead with a tool when a refusal does not reach it.
   *  One turn of the event loop later: the SDK sends the refusal right after the hook returns,
   *  and closing first would lose it. */
  function stop(): void {
    if (stopped !== undefined || session === undefined) return;
    const { close } = session, owner = session, reason = stopped = notCounted();
    setImmediate(() => {
      controller?.abort(reason);
      try { close?.call(owner); } catch (error) {
        console.error(`WARNING stratum: closing the Claude session failed: ${error instanceof Error ? error.message : String(error)}; ${controller === undefined ? "Claude may still be running" : "the run was aborted"}`);
      }
    });
  }

  return {
    /** Starts Claude, asks, and hands over the prompt only when the protection stands. */
    async *start(query: StartClaude, { prompt, options }: ClaudeCall): AsyncGenerator<unknown> {
      if (!is("never started")) {
        throw new Error(`${PROTECTED_ROOTS_ENV} is set, and this protection was already used for a Claude run, so Claude was not started again. Call protectedClaudeWork once for each run.`);
      }
      state = "checking";
      failure = `${PROTECTED_ROOTS_ENV} is set, but the check whether Claude is kept out of those folders was not finished.`;
      controller = options.abortController as AbortController | undefined;
      const signal = controller?.signal;
      let release = (_send: boolean): void => {};
      const checked = new Promise<boolean>(done => { release = done; });
      try {
        session = query({ options, prompt: (async function* () {
          if (await checked) yield { type: "user", session_id: "", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: prompt }] } };
        })() });
      } catch (error) { state = "failed"; throw error; }
      const answer = signal?.aborted ? "the run was cancelled" : await problem(signal, "the run was cancelled");
      // A tool that came before the answer has failed the run already.
      const why = answer ?? (is("checking") ? undefined : "it wanted to use a tool before the check was finished");
      if (why === undefined) state = "checked";
      release(why === undefined);
      if (why !== undefined) {
        fail(`${PROTECTED_ROOTS_ENV} is set, but Claude would not be kept out of those folders, so it was given no work: ${why}. Change that setting, use codex for this step, or remove ${PROTECTED_ROOTS_ENV} to run without protection.`);
        session.close?.();
        signal?.throwIfAborted();
        throw new Error(failure);
      }
      try { yield* session; } catch (error) {
        // The SDK only says that the run was aborted. Say why, unless somebody else cancelled it.
        if (stopped === undefined || (signal?.aborted && signal.reason !== stopped)) throw error;
        throw new Error(stopped.message, { cause: error });
      }
    },
    /** A setting can also arrive while the run is on. Claude asks this before each tool.
     *  Anything but a fine answer refuses the tool and stops the session as well. */
    beforeTool: async (_event?: unknown, _toolUseId?: unknown, hook?: { signal?: AbortSignal }) => {
      if (is("checked")) {
        const why = await problem(hook?.signal, "Claude stopped waiting for the check");
        // Another tool's check may have failed the run in the meantime.
        if (why === undefined && is("checked")) return {};
        if (is("checked")) fail(`${PROTECTED_ROOTS_ENV} is set, but it is not sure that Claude is still kept out of those folders, so the run was stopped: ${why}.`);
      } else state = "failed";
      stop();
      return deny(failure);
    },
    /** A host calls this after the run. Without a finished check nobody knows what the run could write. */
    verify() { if (!is("checked")) throw notCounted(); },
  };
}

const deny = (why: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `${why} Stop here.` } });
