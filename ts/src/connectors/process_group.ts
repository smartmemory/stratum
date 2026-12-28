import { execFileSync } from "node:child_process";
import { processGroupId, processIdentity, procStartTime } from "./proc_identity.js";

/** STRAT-CANCEL-EPERM-1. On macOS, `kill(-pgid, sig)` fails with EPERM (not ESRCH) when every
 *  remaining member of the group is an exited, unreaped zombie, while `kill(pid, 0)` on the same
 *  zombie succeeds. A group like that is already terminated, so EPERM from a group signal or probe
 *  is "gone" only when the group's members are all zombies (or none are left); a genuine EPERM on a
 *  live member stays an error. */
export interface GroupDeps {
  kill: (pid: number, signal: NodeJS.Signals | 0) => void;
  /** `ps` state column of every process in the group; undefined when it cannot be read. */
  groupStates: (pgid: number) => string[] | undefined;
}

export function psGroupStates(pgid: number): string[] | undefined {
  try {
    const out = execFileSync("ps", ["-axo", "pgid=,stat="], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    const states: string[] = [];
    for (const line of out.split("\n")) {
      const [group, stat] = line.trim().split(/\s+/);
      if (Number(group) === pgid && stat) states.push(stat);
    }
    return states;
  } catch { return undefined; }
}

/** A process seen in a group of ours, with the start moment that proves later that it is still the same one. */
export interface GroupMember { pid: number; processStart: string }

/** The living members of a group. Ask only while the group is known to be ours: later they are the proof that it is. */
export async function groupMembers(pgid: number): Promise<GroupMember[]> {
  let listed: string;
  try {
    listed = execFileSync("ps", ["-axo", "pgid=,pid=,stat="], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return []; }
  const pids = listed.split("\n").map((line) => line.trim().split(/\s+/))
    .filter(([group, , stat]) => Number(group) === pgid && stat !== undefined && !stat.startsWith("Z")).map(([, pid]) => Number(pid));
  const members = await Promise.all(pids.map(async (pid) => ({ pid, processStart: await procStartTime(pid) })));
  return members.filter((member): member is GroupMember => member.processStart !== undefined);
}

const REAL: GroupDeps = { kill: (pid, signal) => { process.kill(pid, signal); }, groupStates: psGroupStates };

/** True only for a positively verified zombie-only (or empty) group. An unreadable `ps` is false. */
export function groupIsZombieOnly(pgid: number, deps: Pick<GroupDeps, "groupStates"> = REAL): boolean {
  const states = deps.groupStates(pgid);
  return states !== undefined && states.every((stat) => stat.startsWith("Z"));
}

/** Signal (or probe with 0) a process group. ESRCH, and EPERM on a verified zombie-only group, both
 *  throw an ESRCH-coded error (the "already terminated" answer callers already handle); any other
 *  failure, including EPERM on a live group, is rethrown unchanged. */
export function killGroup(pid: number, signal: NodeJS.Signals | 0, deps: GroupDeps = REAL): void {
  try { deps.kill(-pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "EPERM" && groupIsZombieOnly(pid, deps)) {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH", errno: -3, syscall: "kill" });
    }
    throw error;
  }
}

/** Only ESRCH means gone, plus EPERM on a verified zombie-only group. Any other EPERM means "exists, not ours". */
export function groupState(pid: number): "alive" | "gone" | "unknown" {
  try { killGroup(pid, 0); return "alive"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown"; }
}

/**
 * The one answer to "is what we started as this group still at work?", for commands and agents alike.
 * "gone" needs the whole group to be gone: a leader that ended may have left children at work.
 * "alive" means the leader, or a member noted while the group was ours, is proven to be the same process; only then may
 * the group be signalled.
 */
export async function recordedGroupState(
  pid: number, startTime: string | undefined, identity: typeof processIdentity = processIdentity,
  members: readonly GroupMember[] = [],
): Promise<"alive" | "gone" | "unknown"> {
  const leader = startTime === undefined ? "unknown" : await identity(pid, startTime);
  if (leader === "alive") return "alive";
  if (groupState(pid) === "gone") return "gone";
  for (const { pid: member, processStart } of members) {
    if (await identity(member, processStart) === "alive" && await processGroupId(member) === pid) return "alive";
  }
  if (leader === "unknown") return "unknown";
  // The group answers but its leader is not ours. A pid is not given out again while its old group has members:
  // with another process there the old group is gone, with nobody there our leader ended and left children.
  try { process.kill(pid, 0); return "gone"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM" ? "gone" : "unknown"; }
}
