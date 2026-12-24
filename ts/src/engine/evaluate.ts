import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { processIdentity, procStartTime } from "../connectors/proc_identity.js";
import type { EvaluateRunner, EvaluateRunResult } from "./engine.js";
import type { CommandRecord } from "./state.js";

type Identity = (pid: number, startTime: string) => Promise<"alive" | "dead" | "unknown">;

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
      killGroup(child.pid);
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
    if (child.pid !== undefined) killGroup(child.pid);
    return timedOut(timeoutMs);
  }
  if (outcome.error !== undefined) return { ok: false, kind: "exit", reason: outcome.error.message };
  return await storedResult(files) ?? { ok: false, kind: "exit", reason: `exit code ${String(outcome.code)}` };
}

function killGroup(pid: number): void {
  try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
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

/** Whether a command an earlier Stratum started is still at work. Like `processIdentity`, "dead" is a
 *  positive finding: anything that could not be told is "unknown", and nothing may be started on that. */
async function commandState(record: CommandRecord, identity: Identity): Promise<"alive" | "dead" | "unknown"> {
  const probe = (pid: number): "there" | "gone" | "unknown" => {
    try { process.kill(pid, 0); return "there"; } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown";
    }
  };
  // The shell is gone, but what it started may live on in its group. A group id is not reused while it has members.
  if (probe(record.pid) === "gone") return probe(-record.pid) === "gone" ? "dead" : "unknown";
  return record.processStart === undefined ? "unknown" : await identity(record.pid, record.processStart);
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
    const state = await commandState(record, identity);
    nextState = Date.now() + STATE_EVERY_MS;
    // It may have written its result between the two looks.
    if (state === "dead") return await storedResult(files) ?? "interrupted";
    if (state === "alive") {
      unknownSince = undefined;
      if (Date.now() >= deadline) { killGroup(record.pid); return timedOut(record.timeoutMs); }
    } else {
      unknownSince ??= Date.now();
      if (Date.now() - unknownSince >= UNKNOWN_GRACE_MS) return "unknown";
    }
  }
}

/** Ends a command nobody wants the result of any more. False: it could not be told whether it is still at work. */
export async function endEarlierCommand(record: CommandRecord, identity: Identity = processIdentity): Promise<boolean> {
  const state = await commandState(record, identity);
  if (state === "alive") killGroup(record.pid);
  return state !== "unknown";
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
