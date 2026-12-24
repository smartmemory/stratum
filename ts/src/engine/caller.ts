import { randomUUID } from "node:crypto";
import type { Caller } from "./state.js";

const named = (value: string | undefined, max = 200): string | undefined => {
  const text = value?.trim();
  return text ? text.slice(0, max) : undefined;
};

/** This start of the process: calls that carry the same value came through the same server. */
const CONNECTION = randomUUID().slice(0, 8);

/** The caller behind an MCP connection. The client names itself when it connects. The session is taken only from
 *  `STRATUM_CALLER_SESSION`, or from Claude Code's own variable when the client IS Claude Code: a program started from
 *  a Claude shell inherits that variable without being that session. */
export function mcpCaller(client: { name?: string; version?: string } | undefined, env: NodeJS.ProcessEnv = process.env): Caller {
  const name = named(client?.name);
  const version = named(client?.version);
  const session = named(env.STRATUM_CALLER_SESSION) ?? (name?.startsWith("claude") ? named(env.CLAUDE_CODE_SESSION_ID) : undefined);
  return { via: "mcp", ...(name ? { name } : {}), ...(version ? { version } : {}), ...(session ? { session } : {}), connection: CONNECTION };
}

/** The caller behind a command line. The program that ran it may name itself in `STRATUM_CALLER`. */
export function cliCaller(env: NodeJS.ProcessEnv = process.env): Caller {
  const name = named(env.STRATUM_CALLER);
  const session = named(env.STRATUM_CALLER_SESSION);
  return { via: "cli", ...(name ? { name } : {}), ...(session ? { session } : {}) };
}
