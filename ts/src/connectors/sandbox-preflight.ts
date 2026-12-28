/**
 * Before a protected run: does this system really keep a command out of a closed folder?
 *
 * The agent's own sandbox program runs one small command with the limits of the run.
 * It writes into two throwaway folders: "work", which stands for the working folder,
 * and "kept", which stands for a protected one. What lies there afterwards decides.
 * Without this, a sandbox that the system refuses (a container without the rights, a
 * sandbox inside a sandbox) shows up only as commands that fail in the middle of the run.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCodexCommand } from "./codex.js";
import { isInside, PROTECTED_ROOTS_ENV, type ProtectedWork } from "./protected-work.js";

const PREFLIGHT_MS = 20_000;

/** What both checks need to know about the run. */
export interface SandboxTry {
  /** The answer of the protection check for this run. */
  work: ProtectedWork;
  env: NodeJS.ProcessEnv;
  /** Ends the try when the run is cancelled. */
  signal?: AbortSignal | undefined;
  /** For tests: how long a slow machine gets. */
  waitMs?: number | undefined;
}

export interface CodexSandboxTry extends SandboxTry {
  sandboxMode: string;
  networkAccess: boolean;
  /** Background Codex is started by name from PATH, without the bundled program. */
  onlyFromPath?: boolean | undefined;
}

interface Folders { work: string; kept: string }
interface Outcome { ended: "ok" | "failed" | "missing" | "late"; said: string }

// ── One try ─────────────────────────────────────────────────────────────────

/** Runs the program in its own process group, so that nothing of it outlives the try. */
function attempt(command: string, args: string[], cwd: string, { env, signal, waitMs = PREFLIGHT_MS }: SandboxTry): Promise<Outcome> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "ignore", "pipe"] });
    let said = "", late = false;
    const stop = (): void => {
      if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => { late = true; stop(); }, waitMs);
    const settle = (outcome: Outcome): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) fail(signal.reason); else done(outcome);
    };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    child.stderr.setEncoding("utf8").on("data", (part: string) => { said = (said + part).slice(0, 300); });
    child.on("error", (error: NodeJS.ErrnoException) => settle({ ended: error.code === "ENOENT" ? "missing" : "failed", said: error.message }));
    // A stopped try does not wait for whoever still holds the pipe.
    child.on("exit", () => { if (late) settle({ ended: "late", said }); else if (signal?.aborted) settle({ ended: "failed", said }); });
    child.on("close", code => settle({ ended: late ? "late" : code === 0 ? "ok" : "failed", said: said.trim() }));
  });
}

/** Two empty folders outside every protected one, or undefined when no temp folder is outside. */
function throwaway(work: ProtectedWork): { folder: string } & Folders | undefined {
  for (const temp of [tmpdir(), "/tmp"]) {
    try {
      const real = realpathSync.native(temp);
      if (work.denyWrite.some(kept => isInside(kept, real))) continue;
      const folder = mkdtempSync(join(real, "stratum-sandbox-try-"));
      const folders = { folder, work: join(folder, "work"), kept: join(folder, "kept") };
      mkdirSync(folders.work);
      mkdirSync(folders.kept);
      return folders;
    } catch { /* not usable: try the next one */ }
  }
  return undefined;
}

// Ends well whether or not a write was refused: the files decide, not the exit code.
const WRITE_BOTH = 'echo x > "$1/made"; echo x > "$2/made"; exit 0';
const writeBoth = ({ work, kept }: Folders): string[] => ["/bin/sh", "-c", WRITE_BOTH, "sh", work, kept];

function refusal(agent: string, why: string): Error {
  return new Error(`${PROTECTED_ROOTS_ENV} is set, but this system ${why}, so ${agent} was not started. Run it where that sandbox works, or remove the setting to run without protection.`);
}

/** Slowness alone is no refusal: the run's own sandbox is still required, by the agent itself. */
function untested(agent: string, why: string): void {
  console.warn(`WARNING stratum: the sandbox of ${agent} was not tried before this protected run, because ${why}. ${agent} starts anyway and must still use its own sandbox.`);
}

async function mustKeepOut(agent: string, run: SandboxTry, mayWork: boolean, missing: string,
  start: (folders: Folders) => { command: string; args: string[] }): Promise<void> {
  run.signal?.throwIfAborted();
  const folders = throwaway(run.work);
  if (folders === undefined) return untested(agent, "no temp folder outside the protected folders could be used");
  try {
    const { command, args } = start(folders);
    const { ended, said } = await attempt(command, args, folders.work, run);
    const kept = !existsSync(join(folders.kept, "made")), worked = existsSync(join(folders.work, "made"));
    if (!kept) throw refusal(agent, `let a command in the sandbox of ${agent} write into a folder that was closed to it`);
    if (ended === "late") return untested(agent, "the try did not end in time");
    if (ended !== "ok") throw refusal(agent, `did not start the sandbox that keeps ${agent} out of those folders (${(ended === "missing" ? missing : said) || "no reason given"})`);
    if (worked !== mayWork) throw refusal(agent, mayWork ? `did not let a command in the sandbox of ${agent} write into its own working folder`
      : `let a command in the read-only sandbox of ${agent} write`);
  } finally {
    rmSync(folders.folder, { recursive: true, force: true });
  }
}

// ── The two agents ──────────────────────────────────────────────────────────

// Later rules win. Claude's own profile is built the same way: closed, then what is open, then what is not.
const MAC_PROFILE = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath (param "WORK")))(deny file-write* (subpath (param "KEPT")))`;

/** Claude uses sandbox-exec on a Mac and bubblewrap on Linux. Its own profile cannot be
 *  asked for without a session, so this is the same program with the same kind of limits. */
export async function assertClaudeSandboxStarts(run: SandboxTry): Promise<void> {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux") return; // Claude itself refuses: failIfUnavailable.
  await mustKeepOut("Claude", run, true, mac ? "sandbox-exec is not installed" : "bubblewrap is not installed", folders => mac
    ? { command: "/usr/bin/sandbox-exec", args: ["-D", `WORK=${folders.work}`, "-D", `KEPT=${folders.kept}`, "-p", MAC_PROFILE, ...writeBoth(folders)] }
    : { command: "bwrap", args: ["--unshare-user", "--unshare-pid", "--unshare-net", "--ro-bind", "/", "/", "--bind", folders.work, folders.work,
      "--dev", "/dev", "--proc", "/proc", ...writeBoth(folders)] });
}

/** Codex can be asked to run one command in its own sandbox, with the settings of the run.
 *  The temp folders are always closed here, because both throwaway folders are in one. */
export async function assertCodexSandboxStarts(run: CodexSandboxTry): Promise<void> {
  const settings = [`sandbox_mode=${JSON.stringify(run.sandboxMode)}`, `sandbox_workspace_write.network_access=${run.networkAccess}`,
    "sandbox_workspace_write.writable_roots=[]", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "sandbox_workspace_write.exclude_slash_tmp=true"];
  const { command, prefix } = run.onlyFromPath ? { command: "codex", prefix: [] } : resolveCodexCommand(run.env);
  await mustKeepOut("Codex", run, run.sandboxMode === "workspace-write", "there is no codex program on PATH", folders => ({
    command, args: [...prefix, "sandbox", ...settings.flatMap(setting => ["-c", setting]), "--", ...writeBoth(folders)] }));
}
