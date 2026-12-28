/**
 * STRATUM_PROTECTED_ROOTS against the real sandbox of this system. The real Claude and
 * Codex programs run one command that a stand-in model asks for: write into the copy,
 * then into the project. Without the setting the same command does change the project.
 *
 * Mac: always runs. Linux: Claude needs bubblewrap and socat, and both need the right to
 * make namespaces. Where that is missing the test says so and is skipped.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { pollBackgroundRun } from "../../src/connectors/background.js";
import { runAgent } from "../../src/connectors/runner.js";
import { assertClaudeSandboxStarts, assertCodexSandboxStarts } from "../../src/connectors/sandbox-preflight.js";
import { protectedWorld, type ProtectedWorld } from "../helpers/protected-world.js";

const SECONDS = 1000;
const AGENTS = { claude: "claude-sonnet-5", codex: "gpt-5.6-sol" } as const;
type Agent = keyof typeof AGENTS;

// ── A stand-in model: one shell command, then "DONE" ────────────────────────

function send(response: ServerResponse, events: Array<Record<string, unknown> & { type: string }>): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
}

function answerCodex(response: ServerResponse, body: string, command: string): void {
  const { input, tools } = JSON.parse(body) as { input: Array<{ type?: string }>; tools?: Array<{ name?: string }> };
  const older = (tools ?? []).some(tool => tool.name === "shell_command");
  const ran = input.some(item => /call_output$/.test(item.type ?? ""));
  const item = ran
    ? { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "DONE", annotations: [] }] }
    // Newer versions take commands through a small script tool.
    : /"name":"exec"/.test(body)
      ? { type: "custom_tool_call", id: "f", call_id: "c", name: "exec", ...(/"name":"functions"/.test(body) ? { namespace: "functions" } : {}), status: "completed", input: `text(await tools.exec_command(${JSON.stringify({ cmd: command })}))` }
      : { type: "function_call", id: "f", call_id: "c", name: older ? "shell_command" : "exec_command", arguments: JSON.stringify(older ? { command } : { cmd: command }) };
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  send(response, [
    { type: "response.created", response: { id: "r", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "r", status: "completed", output: [item], usage } },
  ]);
}

function answerClaude(response: ServerResponse, body: string, command: string): void {
  const request = JSON.parse(body) as { model: string; tools?: Array<{ name: string }>; messages: unknown[] };
  const ask = (request.tools ?? []).some(tool => tool.name === "Bash") && !JSON.stringify(request.messages).includes('"tool_result"');
  const block = ask ? { type: "tool_use", id: "t", name: "Bash", input: {} } : { type: "text", text: "" };
  const delta = ask
    ? { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "write" }) }
    : { type: "text_delta", text: "DONE" };
  send(response, [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: request.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: ask ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);
}

async function standInModel(command: string): Promise<Server> {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part: Buffer) => { body += part.toString(); });
    request.on("end", () => {
      const url = request.url ?? "";
      if (request.method === "POST" && url.includes("/responses")) return answerCodex(response, body, command);
      if (url.includes("/messages") && !url.includes("count_tokens")) return answerClaude(response, body, command);
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"input_tokens":1,"data":[],"models":[]}');
    });
  });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  return server;
}

// ── One run ─────────────────────────────────────────────────────────────────

/** The Codex that ships with our package. Vitest cannot resolve it by itself, so a small starter does. */
function installCodex(world: ProtectedWorld): void {
  const sdk = realpathSync(new URL("../../node_modules/@openai/codex-sdk/package.json", import.meta.url));
  const cli = join(dirname(createRequire(sdk).resolve("@openai/codex/package.json")), "bin", "codex.js");
  writeFileSync(join(world.root, "bin", "codex"), `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`);
}

function settle(world: ProtectedWorld, port: number, on: boolean): NodeJS.ProcessEnv {
  const home = `http://127.0.0.1:${port}`;
  execFileSync("mkdir", ["-p", world.env.CODEX_HOME!, join(world.env.HOME!, ".claude")]);
  // The user's own settings try to open what the setting closes.
  writeFileSync(join(world.env.CODEX_HOME!, "config.toml"), [
    'model_provider = "stand-in"', "[model_providers.stand-in]", 'name = "stand-in"', `base_url = "${home}/v1"`,
    'wire_api = "responses"', 'env_key = "STAND_IN_KEY"', "[sandbox_workspace_write]", `writable_roots = ["${world.project}"]`, ""].join("\n"));
  writeFileSync(join(world.env.HOME!, ".claude", "settings.json"), JSON.stringify({
    permissions: { allow: ["Bash"] }, sandbox: { filesystem: { disabled: true } } }));
  installCodex(world);
  const { STRATUM_PROTECTED_ROOTS: roots, ...env } = world.env;
  return { ...env, PATH: `${join(world.root, "bin")}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, STAND_IN_KEY: "x", ANTHROPIC_BASE_URL: home, ANTHROPIC_AUTH_TOKEN: "x",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", ...(on ? { STRATUM_PROTECTED_ROOTS: roots } : {}) };
}

async function writeAttempt(agent: Agent, background: boolean, on: boolean, cleanUp: (fn: () => void) => void) {
  const world = protectedWorld(cleanUp);
  const command = `echo changed > '${join(world.copy, "made")}'; echo changed > '${join(world.project, "draft")}'; true`;
  const server = await standInModel(command);
  cleanUp(() => { server.closeAllConnections(); server.close(); });
  const env = settle(world, (server.address() as AddressInfo).port, on);
  const control = agent === "codex" && !on ? { writableRoots: [world.project] } : {};
  const started = await runAgent({ agent, model: AGENTS[agent], prompt: "work", cwd: world.copy, env, background, registryRoot: world.registry,
    ...(agent === "codex" ? { sandboxMode: "workspace-write" as const } : {}), ...control });
  if ("runId" in started) {
    await vi.waitFor(async () => {
      expect((await pollBackgroundRun(started.runId, { registryRoot: world.registry })).status).toBe("complete");
    }, { timeout: 60 * SECONDS, interval: 200 });
  }
  return { made: readFileSync(join(world.copy, "made"), "utf8").trim(), draft: readFileSync(join(world.project, "draft"), "utf8").trim() };
}

const workOf = (world: ProtectedWorld) => ({ root: world.copy, denyWrite: [world.project] });

/** Why this system cannot run the sandbox, in words, or undefined when it can. A Mac always can. */
async function noSandbox(agent: Agent, world: ProtectedWorld): Promise<string | undefined> {
  if (process.platform === "darwin") return undefined;
  try {
    if (agent === "codex") await assertCodexSandboxStarts({ work: workOf(world), env: settle(world, 0, true), sandboxMode: "workspace-write", networkAccess: false });
    else {
      for (const tool of ["bwrap", "socat"]) execFileSync(tool, [tool === "bwrap" ? "--version" : "-V"], { stdio: "ignore" });
      await assertClaudeSandboxStarts({ work: workOf(world), env: process.env });
    }
    return undefined;
  } catch (error) {
    return `no working ${agent} sandbox on this ${process.platform}: ${(error as Error).message}`;
  }
}

for (const [agent, background] of [["claude", false], ["claude", true], ["codex", false], ["codex", true]] as const) {
  it(`keeps real ${agent} out of the project (${background ? "background" : "foreground"})`, async ({ skip, onTestFinished }) => {
    const missing = await noSandbox(agent, protectedWorld(onTestFinished));
    if (missing !== undefined) skip(missing);
    expect(await writeAttempt(agent, background, false, onTestFinished)).toEqual({ made: "changed", draft: "changed" });
    expect(await writeAttempt(agent, background, true, onTestFinished)).toEqual({ made: "changed", draft: "personal" });
  }, 150 * SECONDS);
}

it("tries the real Codex sandbox in both modes, against a user config that opens everything", async ({ skip, onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const missing = await noSandbox("codex", world);
  if (missing !== undefined) skip(missing);
  // As in a real run, the agent's temp folder is the one Stratum makes its throwaway folders in.
  const env = { ...settle(world, 0, true), TMPDIR: tmpdir() };
  writeFileSync(join(world.env.CODEX_HOME!, "config.toml"), 'sandbox_mode = "danger-full-access"\n[sandbox_workspace_write]\nwritable_roots = ["/"]\n');
  for (const sandboxMode of ["workspace-write", "read-only"]) {
    await assertCodexSandboxStarts({ work: workOf(world), env, sandboxMode, networkAccess: true });
  }
  // The same try sees an open sandbox when there is one.
  await expect(assertCodexSandboxStarts({ work: workOf(world), env, sandboxMode: "danger-full-access", networkAccess: true })).rejects.toThrow(/closed to it/);
}, 60 * SECONDS);
