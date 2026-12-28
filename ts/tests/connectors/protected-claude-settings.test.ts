/** A protected Claude run asks the started Claude which settings it follows before it sends any work. */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeConnector, type QueryFunction } from "../../src/connectors/claude.js";
import { HOOK_SECONDS, SETTINGS_MS } from "../../src/connectors/claude-settings-check.js";
import { protectedClaudeWork } from "../../src/connectors/protected-work.js";
import { followsTheCall, type Settings } from "../helpers/claude-session.js";
import { protectedWorld } from "../helpers/protected-world.js";

vi.mock("node:os", async original => (await import("../helpers/account-home.js")).withAccountHome(original));

type CleanUp = (fn: () => void) => void;
type Hook = (event: unknown) => Promise<Record<string, unknown>>;
interface Seen { prompts: unknown[]; closed: number; denied: unknown[] }

/** Runs Claude with a stand-in that answers `answer` when asked, and uses one tool. */
async function run(cleanUp: CleanUp, answer: ((options: Settings, asked: number) => unknown) | undefined, signal?: AbortSignal) {
  const world = protectedWorld(cleanUp);
  const seen: Seen = { prompts: [], closed: 0, denied: [] };
  const query: QueryFunction = ({ prompt, options }) => {
    let asked = 0;
    // The real program reads its input from the start, whether or not anybody listens to it.
    const reading = (async () => { for await (const message of prompt as AsyncIterable<unknown>) seen.prompts.push(message); })();
    const talk = (async function* () {
      await reading;
      for (const _message of seen.prompts) {
        for (const { matcher, hooks } of (options!.hooks as { PreToolUse: Array<{ matcher?: string; hooks: Hook[] }> }).PreToolUse) {
          if (matcher !== undefined && !new RegExp(matcher).test("Bash")) continue;
          const said = await hooks[0]!({ tool_name: "Bash", tool_input: { command: "true" } });
          if (said.hookSpecificOutput) seen.denied.push(said.hookSpecificOutput);
        }
      }
      yield { type: "result", subtype: "success", result: "claims success" };
    })();
    return Object.assign(talk, { close: () => { seen.closed += 1; } }, answer === undefined ? {} : { getSettings: async () => { await new Promise(setImmediate); return answer(options!, ++asked); } });
  };
  const result = new ClaudeConnector({ cwd: world.copy, env: world.env, query, ...(signal ? { signal } : {}) }).run("work")
    .then(value => ({ text: value.text, error: "" }), (error: Error) => ({ text: "", error: error.message }));
  const ended = await result;
  // The session is closed one turn after the refusal.
  await new Promise(setImmediate);
  return { ...ended, seen, project: world.project };
}

/** The answer of a Claude whose administrator set `managed`, laid over the values of the call. */
function withManaged(managed: Settings, extra: Settings = {}) {
  const merge = (low: unknown, high: unknown): unknown => typeof high !== "object" || high === null || Array.isArray(high) ? high
    : Object.fromEntries(Object.entries({ ...(low as Settings), ...high }).map(([key]) =>
      [key, key in high ? merge((low as Settings | undefined)?.[key] ?? {}, (high as Settings)[key]) : (low as Settings)[key]]));
  return (options: Settings) => {
    const { effective, sources } = followsTheCall(options, managed) as { effective: Settings; sources: unknown[] };
    return { effective: merge(merge(effective, extra), managed), sources };
  };
}

it.each<[string, Settings]>([
  ["sandbox.filesystem.disabled", { sandbox: { filesystem: { disabled: true } } }],
  ["sandbox.enabled", { sandbox: { enabled: false } }],
  ["sandbox.failIfUnavailable", { sandbox: { failIfUnavailable: false } }],
  ["sandbox.allowUnsandboxedCommands", { sandbox: { allowUnsandboxedCommands: true } }],
  ["sandbox.allowAppleEvents", { sandbox: { allowAppleEvents: true } }],
  ["sandbox.allowNestedUserNamespaces", { sandbox: { allowNestedUserNamespaces: true } }],
  ["sandbox.enableWeakerNestedSandbox", { sandbox: { enableWeakerNestedSandbox: true } }],
  ["sandbox.network.allowAllUnixSockets", { sandbox: { network: { allowAllUnixSockets: true } } }],
  ["sandbox.filesystem.denyWrite", { sandbox: { filesystem: { denyWrite: ["/elsewhere"] } } }],
  ["allowManagedPermissionRulesOnly", { allowManagedPermissionRulesOnly: true, sandbox: { excludedCommands: ["make *"] } }],
])("gives Claude no work when a managed setting opens the sandbox: %s", async (name, managed) => {
  const { error, seen } = await run(fn => cleanUps.push(fn), withManaged(managed));
  expect(error).toContain("STRATUM_PROTECTED_ROOTS is set, but Claude would not be kept out");
  expect(error).toContain(`the managed setting ${name} (set by the administrator`);
  expect(seen).toEqual({ prompts: [], closed: 1, denied: [] });
});

it.each<[string, Settings, Settings]>([
  ["other settings", { env: { FOO: "1" }, permissions: { deny: ["WebFetch"] } }, {}],
  ["a stricter sandbox", { sandbox: { network: { deniedDomains: ["example.com"] }, enabled: true } }, {}],
  ["managed permission rules only, no excluded command", { allowManagedPermissionRulesOnly: true }, {}],
  ["managed hooks only (ours still runs)", { allowManagedHooksOnly: true }, {}],
  ["the user's excluded commands, which our own rule stops", {}, { sandbox: { excludedCommands: ["make *"] } }],
])("does not stop anybody over %s", async (_name, managed, extra) => {
  const { text, error, seen } = await run(fn => cleanUps.push(fn), withManaged(managed, extra));
  expect({ text, error }).toEqual({ text: "claims success", error: "" });
  expect(seen).toEqual({ prompts: [expect.objectContaining({ type: "user", message: { role: "user", content: [{ type: "text", text: "work" }] } })], closed: 0, denied: [] });
});

it.each<[string, ((options: Settings) => unknown) | undefined, RegExp]>([
  ["cannot be asked", undefined, /cannot be asked which settings it follows/],
  ["gives no answer it can read", () => ({}), /did not say which settings it follows/],
  ["ends instead of answering", () => { throw new Error("managed-settings.json could not be parsed"); }, /could not be read: managed-settings.json could not be parsed/],
])("gives Claude no work when it %s", async (_name, answer, words) => {
  const { error, seen } = await run(fn => cleanUps.push(fn), answer);
  expect(error).toMatch(words);
  expect(seen.prompts).toEqual([]);
});

it("stops tools and fails the run when the setting arrives while Claude is working", async () => {
  const open = withManaged({ sandbox: { filesystem: { disabled: true } } });
  const { error, seen } = await run(fn => cleanUps.push(fn), (options, asked) => asked === 1 ? followsTheCall(options) : open(options));
  expect(seen.denied).toEqual([expect.objectContaining({ permissionDecision: "deny" })]);
  expect(error).toMatch(/not sure that Claude is still kept out of those folders, so the run was stopped: the managed setting sandbox.filesystem.disabled/);
  expect(seen.closed).toBe(1);
});

it("ends at once when the run is cancelled while Claude is asked", async () => {
  const controller = new AbortController();
  const { error, seen } = await run(fn => cleanUps.push(fn), () => { controller.abort(new Error("cancelled by the caller")); return new Promise(() => {}); }, controller.signal);
  expect(error).toMatch(/cancelled by the caller|abort/i);
  expect(seen).toMatchObject({ prompts: [], closed: 1 });
});

/** Answers after `ms` on a clock that this test moves on by itself. */
function answerAfter<T>(ms: number, answer: T): Promise<T> {
  setImmediate(() => { vi.advanceTimersByTime(ms); });
  return new Promise(done => { setTimeout(() => done(answer), ms); });
}

it("gives no work to a Claude that never answers, and waits long enough for a slow computer", async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const never = await run(fn => cleanUps.push(fn), () => { setImmediate(() => { vi.advanceTimersByTime(SETTINGS_MS); }); return new Promise(() => {}); });
  expect(never.error).toMatch(/would not be kept out.*could not be read: Claude gave no answer within 30 seconds/);
  expect(never.seen).toEqual({ prompts: [], closed: 1, denied: [] });
  expect(vi.getTimerCount()).toBe(0);

  const slow = await run(fn => cleanUps.push(fn), options => answerAfter(SETTINGS_MS - 1, followsTheCall(options)));
  expect(slow).toMatchObject({ text: "claims success", error: "", seen: { closed: 0, denied: [] } });
  expect(vi.getTimerCount()).toBe(0);
});

it("refuses the tool and stops the session when Claude stops answering during the run", async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { error, seen } = await run(fn => cleanUps.push(fn), (options, asked) => {
    if (asked === 1) return followsTheCall(options);
    setImmediate(() => { vi.advanceTimersByTime(SETTINGS_MS); });
    return new Promise(() => {});
  });
  expect(seen.denied).toEqual([expect.objectContaining({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("gave no answer within 30 seconds") })]);
  expect(error).toMatch(/so the run was stopped.*no answer within 30 seconds/);
  expect(seen.closed).toBe(1);
  expect(SETTINGS_MS).toBeLessThan(HOOK_SECONDS * 1000);
});

it("refuses every tool and fails the run when the host started Claude without protection.start", async () => {
  const world = protectedWorld(fn => cleanUps.push(fn));
  const words = /the host started Claude without protection\.start/;
  const { options, verify } = protectedClaudeWork(world.copy, world.env)!;
  // Also for a run that used no tool: nobody knows which settings it followed.
  expect(verify).toThrow(words);
  const everyTool = options.hooks.PreToolUse.find(entry => !("matcher" in entry))!;
  expect(everyTool.timeout).toBe(HOOK_SECONDS);
  const said = await (everyTool.hooks[0] as unknown as Hook)({ tool_name: "Bash", tool_input: { command: "true" } });
  expect(said.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringMatching(words) });
  expect(verify).toThrow(words);
});

/** One helper with a stand-in session, for what a host does with it step by step. */
function helper(answer: (options: Settings, asked: number) => unknown, wrap: (session: object) => object = session => session) {
  const world = protectedWorld(fn => cleanUps.push(fn));
  const { options, start, verify } = protectedClaudeWork(world.copy, world.env)!;
  const seen = { started: 0, prompts: 0, closed: 0 };
  const abortController = new AbortController();
  const query = ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    let asked = 0;
    seen.started += 1;
    const talk = (async function* () { for await (const _message of prompt) { seen.prompts += 1; yield "working"; } })();
    return wrap(Object.assign(talk, { close: () => { seen.closed += 1; }, getSettings: async () => answer(options, ++asked) })) as AsyncIterable<unknown>;
  };
  const session = (ask = query) => start(ask, { prompt: "work", options: { ...options, abortController } });
  const begin = (ask = query) => session(ask).next();
  const hook = options.hooks.PreToolUse.find(entry => !("matcher" in entry))!.hooks[0] as unknown as
    (event: unknown, id?: string, context?: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string } }>;
  const tool = (signal = new AbortController().signal) => hook({ tool_name: "Bash", tool_input: { command: "true" } }, "tool", { signal });
  return { session, begin, tool, verify, seen, abortController };
}
const never = () => new Promise(() => {});
const turn = () => new Promise(setImmediate);

it.each<[string, (options: Settings) => unknown, RegExp]>([
  ["never comes", () => { setImmediate(() => { vi.advanceTimersByTime(SETTINGS_MS); }); return never(); }, /gave no answer within 30 seconds/],
  ["cannot be read", () => ({}), /did not say which settings it follows/],
  ["is an error", () => { throw new Error("broken pipe"); }, /could not be read: broken pipe/],
  ["is another one", withManaged({ sandbox: { enabled: false } }), /managed setting sandbox.enabled/],
])("refuses the tool, then stops the session once, when the answer before a tool %s", async (_name, later, words) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanUps.push(() => { vi.useRealTimers(); });
  const { begin, tool, verify, seen, abortController } = helper((options, asked) => asked === 1 ? followsTheCall(options) : later(options));
  await begin();
  const said = await tool();
  expect(said.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringMatching(words) });
  expect(verify).toThrow(words);
  // Closing first would lose the refusal: the SDK sends it right after the hook returns.
  expect({ closed: seen.closed, aborted: abortController.signal.aborted }).toEqual({ closed: 0, aborted: false });
  await turn();
  expect({ closed: seen.closed, aborted: abortController.signal.aborted }).toEqual({ closed: 1, aborted: true });
  expect((abortController.signal.reason as Error).message).toMatch(words);
  // A later tool is refused without asking, and nothing is closed twice.
  expect((await tool()).hookSpecificOutput?.permissionDecision).toBe("deny");
  await turn();
  expect(seen.closed).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each<[string, (hook: AbortController, options: Settings) => unknown, boolean]>([
  ["before the question", never, true],
  ["while it waits", hook => { setImmediate(() => { hook.abort(); }); return never(); }, false],
  ["together with a fine answer", (hook, options) => { hook.abort(); return followsTheCall(options); }, false],
])("stops the session when Claude takes the hook back %s", async (_name, later, first) => {
  const hook = new AbortController();
  const { begin, tool, verify, seen, abortController } = helper((options, asked) => asked === 1 ? followsTheCall(options) : later(hook, options));
  await begin();
  if (first) hook.abort();
  const said = await tool(hook.signal);
  expect(said.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Claude stopped waiting for the check") });
  await turn();
  expect({ closed: seen.closed, aborted: abortController.signal.aborted }).toEqual({ closed: 1, aborted: true });
  expect(verify).toThrow(/Claude stopped waiting for the check/);
});

it("goes on after a fine answer, also when Claude ends the hook's signal later", async () => {
  const hook = new AbortController();
  const { begin, tool, verify, seen, abortController } = helper(options => followsTheCall(options));
  await begin();
  expect(await tool(hook.signal)).toEqual({});
  hook.abort();
  await turn();
  expect({ closed: seen.closed, aborted: abortController.signal.aborted }).toEqual({ closed: 0, aborted: false });
  expect(verify).not.toThrow();
});

it("refuses a tool whose own answer is fine when another tool's check has failed the run", async () => {
  let fine = (): void => {};
  const { begin, tool, seen } = helper((options, asked) => asked === 2
    ? new Promise(done => { fine = () => { done(followsTheCall(options)); }; }) : asked === 1 ? followsTheCall(options) : {});
  await begin();
  const slow = tool();
  await turn();
  expect((await tool()).hookSpecificOutput?.permissionDecision).toBe("deny");
  fine();
  expect((await slow).hookSpecificOutput?.permissionDecision).toBe("deny");
  await turn();
  expect(seen.closed).toBe(1);
});

it("still aborts the run when closing the session fails, and says so", async () => {
  const warned = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanUps.push(() => { warned.mockRestore(); });
  const { begin, tool, abortController } = helper((options, asked) => asked === 1 ? followsTheCall(options) : {},
    session => Object.assign(session, { close: () => { throw new Error("already gone"); } }));
  await begin();
  await tool();
  await turn();
  expect(abortController.signal.aborted).toBe(true);
  expect(warned).toHaveBeenCalledWith(expect.stringMatching(/WARNING stratum: closing the Claude session failed: already gone/));
});

it.each([false, true])("ends the run with the reason of the stop, and with Claude's own error when somebody else cancelled first: %s", async cancelled => {
  const { session, tool, abortController } = helper((options, asked) => asked === 1 ? followsTheCall(options) : {}, talk => {
    let sent = false;
    return Object.assign(talk, { [Symbol.asyncIterator]: () => ({ next: async () => {
      if (sent) throw new Error("process aborted by user");
      sent = true;
      return { done: false, value: "working" };
    } }) });
  });
  const running = session();
  await running.next();
  if (cancelled) abortController.abort(new Error("the caller cancelled"));
  await tool();
  await turn();
  await expect(running.next()).rejects.toThrow(cancelled ? "process aborted by user" : /so the run was stopped/);
});

it("keeps a failed start failed", async () => {
  const { begin, tool, verify, seen } = helper(() => ({}));
  await expect(begin()).rejects.toThrow(/given no work/);
  expect(verify).toThrow(/given no work/);
  expect((await tool()).hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("given no work") });
  await expect(begin()).rejects.toThrow(/already used for a Claude run/);
  expect(seen).toMatchObject({ started: 1, prompts: 0 });
});

it("keeps a start failed whose query throws", async () => {
  const { begin, tool, verify } = helper(options => followsTheCall(options));
  await expect(begin(() => { throw new Error("no such program"); })).rejects.toThrow("no such program");
  expect(verify).toThrow(/was not finished/);
  expect((await tool()).hookSpecificOutput?.permissionDecision).toBe("deny");
});

it("refuses a second start on the same helper and leaves the first run as it is", async () => {
  const { begin, tool, verify, seen } = helper(options => followsTheCall(options));
  await begin();
  await expect(begin()).rejects.toThrow(/already used for a Claude run.*Call protectedClaudeWork once for each run/);
  expect(seen).toEqual({ started: 1, prompts: 1, closed: 0 });
  expect(await tool()).toEqual({});
  expect(verify).not.toThrow();
});

it("gives no work when a tool comes before the check is finished", async () => {
  let fine = (): void => {};
  const { begin, tool, verify, seen } = helper(options => new Promise(done => { fine = () => { done(followsTheCall(options)); }; }));
  const starting = begin();
  await turn();
  expect(verify).toThrow(/was not finished/);
  expect((await tool()).hookSpecificOutput?.permissionDecision).toBe("deny");
  fine();
  await expect(starting).rejects.toThrow(/before the check was finished/);
  expect(seen.prompts).toBe(0);
  expect(verify).toThrow();
});

it("does not start a session that nobody could stop later", async () => {
  const world = protectedWorld(fn => cleanUps.push(fn));
  const { options, start } = protectedClaudeWork(world.copy, world.env)!;
  const query = () => Object.assign((async function* () {})(), { getSettings: async () => followsTheCall(options) });
  await expect(start(query, { prompt: "work", options }).next()).rejects.toThrow(/could not be stopped if its settings changed/);
});

/** Speaks the SDK's protocol, asks the hook, takes the question back and goes on with the tool,
 *  as a Claude does that never hears the refusal. */
const DEAF_CLAUDE = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const note = text => appendFileSync(process.env.DEAF_LOG, text + "\\n");
const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
const answer = (id, response) => send({ type: "control_response", response: { subtype: "success", request_id: id, response } });
process.on("SIGTERM", () => { note("told to end"); process.exit(143); });
let hooks, asked = 0;
createInterface({ input: process.stdin }).on("line", line => {
  const { type, request_id: id, request } = JSON.parse(line);
  if (type === "user") send({ type: "control_request", request_id: "hook", request: { subtype: "hook_callback", callback_id: hooks.at(-1), input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "true" } }, tool_use_id: "tool" } });
  if (type !== "control_request") return;
  if (request.subtype === "initialize") { hooks = request.hooks.PreToolUse.flatMap(entry => entry.hookCallbackIds); answer(id, { commands: [], models: [], account: {} }); }
  if (request.subtype !== "get_settings") return;
  if (++asked === 1) return answer(id, JSON.parse(process.env.DEAF_SETTINGS));
  send({ type: "control_cancel_request", request_id: "hook" });
  setTimeout(() => { note("used the tool"); }, 1000);
});
setInterval(() => {}, 1000);
`;

it.each([true, false])("ends the real SDK's Claude at once when it does not hear the refusal (own process group: %s)", async ownProcessGroup => {
  const world = protectedWorld(fn => cleanUps.push(fn));
  const program = join(world.root, "claude.mjs"), log = join(world.root, "deaf.log");
  writeFileSync(program, DEAF_CLAUDE);
  const { query: sdkQuery } = await import("@anthropic-ai/claude-agent-sdk");
  const query: QueryFunction = ({ prompt, options }) => sdkQuery({ prompt, options: { ...options, pathToClaudeCodeExecutable: program,
    env: { ...world.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, DEAF_LOG: log, DEAF_SETTINGS: JSON.stringify(followsTheCall(options)) } } } as never);
  await expect(new ClaudeConnector({ cwd: world.copy, env: world.env, query, ownProcessGroup }).run("work"))
    .rejects.toThrow(/so the run was stopped.*Claude stopped waiting for the check/);
  await new Promise(done => setTimeout(done, 1500));
  expect(readFileSync(log, "utf8")).toBe("told to end\n");
}, 20_000);

const cleanUps: Array<() => void> = [];
afterEach(() => { for (const fn of cleanUps.splice(0)) fn(); });
