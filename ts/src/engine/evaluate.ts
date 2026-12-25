import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { processIdentity, procStartTime } from "../connectors/proc_identity.js";
import { groupMembers, groupState, killGroup, recordedGroupState } from "../connectors/process_group.js";
import type { EvaluateRunner, EvaluateRunResult } from "./engine.js";
import type { CommandRecord } from "./state.js";

type Identity = typeof processIdentity;

/**
 * Runs the declared command ($1) so that its result outlives this process: output goes to files
 * ($2.out, $2.err) and $2.code appears last, once everything is written. The command does not start
 * before a line arrives on fd 3, which is sent only after its record is stored; when Stratum dies
 * before that, the read ends and the command never ran. The two `cat`s keep the wait for background
 * children that still hold the output open.
 */
const WRAPPER = `IFS= read -r go <&3 || exit 125
exec 3<&-
{ { { /bin/sh -c "$1" < "$2.in"; echo "$?" > "$2.part"; } 2>&3 3>&- | cat > "$2.out" 3>&-; } 3>&1 | cat > "$2.err"; }
mv "$2.part" "$2.code"`;

/**
 * Default `EvaluateRunner`: runs the declared command through `/bin/sh -c`,
 * hands the bound input to it as JSON on stdin, and reads a JSON verdict from
 * stdout. It only classifies the *transport* outcome — exit / timeout / parse.
 * The engine owns the trust schema, so this never fabricates a verdict.
 */
export function createEvaluateRunner(): EvaluateRunner {
  return async ({ command, input, timeoutMs }, context, watch) => {
    const own = watch === undefined ? await mkdtemp(join(tmpdir(), "stratum-command-")) : undefined;
    const files = watch?.files ?? join(own!, "command");
    try {
      if (own === undefined) {
        // A result left by an earlier, settled start must never pass for this one's.
        await rm(dirname(files), { recursive: true, force: true });
        await mkdir(dirname(files), { recursive: true });
      }
      await writeFile(`${files}.in`, input === undefined ? "" : JSON.stringify(input), "utf8");
      return await runCommand(command, files, timeoutMs, context.workspaceRoot, watch?.started);
    } finally {
      if (own !== undefined) await rm(own, { recursive: true, force: true });
    }
  };
}

async function runCommand(
  command: string, files: string, timeoutMs: number, cwd: string | undefined,
  started: ((process: Pick<CommandRecord, "pid" | "processStart">) => Promise<void>) | undefined,
): Promise<EvaluateRunResult> {
  // `detached` makes the shell its own process-group leader, so a timeout
  // can SIGKILL the whole tree (`-pid`) — killing only the shell would
  // orphan grandchildren it backgrounded, leaking work and stdio handles.
  const child = spawn("/bin/sh", ["-c", WRAPPER, "/bin/sh", command, files], {
    ...(cwd !== undefined ? { cwd } : {}),
    stdio: ["ignore", "ignore", "ignore", "pipe"],
    detached: true,
  });
  const ended = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("exit", (code) => resolve({ code }));
  });
  const go = child.stdio[3] as NodeJS.WritableStream | null | undefined;
  // A shell that is already gone turns the go line into an EPIPE; `ended` carries the real outcome.
  go?.on("error", () => {});
  if (child.pid !== undefined && started !== undefined) {
    try {
      const processStart = await procStartTime(child.pid);
      await started({ pid: child.pid, ...(processStart !== undefined ? { processStart } : {}) });
    } catch (error) {
      await endGroup(child.pid);
      throw error;
    }
  }
  go?.end("go\n");
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
  const outcome = await Promise.race([ended, timeout]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    // Kill the process group, not just the shell, so backgrounded children die too.
    if (child.pid !== undefined && !await endGroup(child.pid)) {
      console.warn(`a command that ran out of time may still be at work (process group ${child.pid})`);
    }
    return timedOut(timeoutMs);
  }
  if (outcome.error !== undefined) return { ok: false, kind: "exit", reason: outcome.error.message };
  return await storedResult(files) ?? { ok: false, kind: "exit", reason: `exit code ${String(outcome.code)}` };
}

/** How long an end is waited for before the answer is "could not be told". */
const END_WAIT_MS = 3_000;

/** Whether the whole group is seen to be gone within the wait. */
async function groupEnds(pid: number, waitMs = END_WAIT_MS): Promise<boolean> {
  for (const end = Date.now() + waitMs; groupState(pid) !== "gone"; await new Promise((resolve) => setTimeout(resolve, 20))) {
    if (Date.now() >= end) return false;
  }
  return true;
}

/** Kills a group that is proven to be ours. A signal is not an end: true only when the group is gone. */
async function endGroup(pid: number): Promise<boolean> {
  try { killGroup(pid, "SIGKILL"); } catch { /* gone already, or not ours to signal: the look below tells */ }
  return groupEnds(pid);
}

function timedOut(timeoutMs: number): EvaluateRunResult {
  return { ok: false, kind: "timeout", reason: `command exceeded ${timeoutMs}ms` };
}

/** The outcome a finished command left behind; undefined while there is none. */
async function storedResult(files: string): Promise<EvaluateRunResult | undefined> {
  let code: string;
  try { code = (await readFile(`${files}.code`, "utf8")).trim(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (code !== "0") {
    const stderr = (await readFile(`${files}.err`, "utf8")).trim();
    return { ok: false, kind: "exit", reason: `exit code ${code}${stderr ? `: ${stderr}` : ""}` };
  }
  try {
    return { ok: true, result: JSON.parse(await readFile(`${files}.out`, "utf8")) };
  } catch (error) {
    return { ok: false, kind: "parse", reason: error instanceof Error ? error.message : String(error) };
  }
}

const POLL_MS = 100;
const STATE_EVERY_MS = 1_000;
/** A process that is just ending can be unreadable for a moment; only a lasting "unknown" counts. */
const UNKNOWN_GRACE_MS = 3_000;

/**
 * The result of a command an earlier Stratum started: waits while it is at work, up to the command's
 * own time limit, and never starts anything. "interrupted": it is gone and left no result.
 */
export async function earlierCommandResult(
  record: CommandRecord, files: string, identity: Identity = processIdentity,
): Promise<EvaluateRunResult | "interrupted" | "unknown"> {
  const deadline = Date.parse(record.startedAt) + record.timeoutMs;
  let unknownSince: number | undefined;
  for (let nextState = 0; ; await new Promise((resolve) => setTimeout(resolve, POLL_MS))) {
    const result = await storedResult(files);
    if (result !== undefined) return result;
    if (Date.now() < nextState) continue;
    const state = await recordedGroupState(record.pid, record.processStart, identity);
    nextState = Date.now() + STATE_EVERY_MS;
    // It may have written its result between the two looks.
    if (state === "gone") return await storedResult(files) ?? "interrupted";
    if (state === "alive") {
      unknownSince = undefined;
      if (Date.now() >= deadline) return await endGroup(record.pid) ? timedOut(record.timeoutMs) : "unknown";
    } else {
      unknownSince ??= Date.now();
      if (Date.now() - unknownSince >= UNKNOWN_GRACE_MS) return "unknown";
    }
  }
}

/** Whether anything of this command may still be at work. */
export async function commandAtWork(record: CommandRecord, identity: Identity = processIdentity): Promise<boolean> {
  return await recordedGroupState(record.pid, record.processStart, identity, record.members) !== "gone";
}

/** The last shell of a command that just wrote its result needs a moment to go. */
const SETTLE_WAIT_MS = 250;

/**
 * What stays on record once the step has its outcome: nothing when the whole group is gone, else the command with its
 * living members. `own`: this process started it, so the group is ours although its first process has ended.
 */
export async function commandLeftBehind(record: CommandRecord, own: boolean, identity: Identity = processIdentity): Promise<CommandRecord | undefined> {
  const state = await recordedGroupState(record.pid, record.processStart, identity, record.members);
  if (state === "gone") return undefined;
  const members = own || state === "alive" ? await groupMembers(record.pid) : [];
  if (await groupEnds(record.pid, SETTLE_WAIT_MS)) return undefined;
  return { ...record, settled: true, ...(members.length > 0 ? { members } : {}) };
}

/** Ends a command nobody wants the result of any more. True only when everything it started is gone. Without proof that
 *  the group is ours it gets no signal, only a moment to end by itself. */
export async function endEarlierCommand(record: CommandRecord, identity: Identity = processIdentity): Promise<boolean> {
  const state = await recordedGroupState(record.pid, record.processStart, identity, record.members);
  if (state === "gone") return true;
  return state === "alive" ? endGroup(record.pid) : groupEnds(record.pid);
}

/** Where a step's command keeps its input and output while it runs: beside the run files, one folder per step. */
export function commandFiles(stateRoot: string, runId: string, stepId: string): string {
  return join(stateRoot, ".commands", runId, encodeURIComponent(stepId), "command");
}

export async function removeCommandFiles(all: readonly string[]): Promise<void> {
  for (const files of all) {
    await rm(dirname(files), { recursive: true, force: true });
    // Gone with its last command; another step's folder keeps it.
    await rmdir(dirname(dirname(files))).catch(() => undefined);
  }
}
