/** The person's own switch for Devin: how it is read, and that setting it touches nothing else in the file. */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEVIN_UNPROTECTED_WARNING, devinSwitchPath, readDevinSwitch, setDevinSwitch } from "../../src/config/devin-protection.js";
import { loadStratumConfig } from "../../src/config/index.js";
import { setAccountHome } from "../helpers/account-home.js";

vi.mock("node:os", async original => (await import("../helpers/account-home.js")).withAccountHome(original));

const ON = "[protectedRoots]\nallowDevin = true\n";
let root: string;
let file: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "test_stratum_switch_")));
  setAccountHome(root);
  file = join(root, ".stratum", "config.toml");
});
afterEach(() => {
  setAccountHome(undefined);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
function put(text: string | Buffer): void {
  mkdirSync(join(root, ".stratum"), { recursive: true });
  writeFileSync(file, text);
}

// ── Reading ─────────────────────────────────────────────────────────────────

it("is off when there is no file, no table or no key, and when it says false", () => {
  expect(readDevinSwitch()).toEqual({ on: false, path: file });
  for (const text of ["", "[sandbox]\nnetworkAccess = true\n", "[protectedRoots]\n", "[protectedRoots]\nallowDevin = false\n", "# " + ON.replace("\n", " ")]) {
    put(text);
    expect(readDevinSwitch()).toEqual({ on: false, path: file });
  }
});

it("is on only for exactly true", () => {
  put(ON);
  expect(readDevinSwitch()).toEqual({ on: true, path: file });
  put("protectedRoots.allowDevin = true\n");
  expect(readDevinSwitch().on).toBe(true);
});

it.each([
  ["a word instead of true", '[protectedRoots]\nallowDevin = "true"\n', /must be true or false/],
  ["a number", "[protectedRoots]\nallowDevin = 1\n", /must be true or false/],
  ["not a table", "protectedRoots = true\n", /must be a table/],
  ["a list of tables", "[[protectedRoots]]\nallowDevin = true\n", /must be a table/],
  ["another key beside it", ON + "allowClaude = true\n", /unknown config key "protectedRoots.allowClaude"/],
  ["broken TOML", ON + "[sandbox\n", /./],
])("is off, and says why, for %s", (_name, text, why) => {
  put(text);
  expect(readDevinSwitch()).toEqual({ on: false, path: file, problem: expect.stringMatching(why) });
});

it("is off, and says why, when the file cannot be read or the account has no folder", () => {
  mkdirSync(file, { recursive: true });
  expect(readDevinSwitch()).toEqual({ on: false, path: file, problem: expect.any(String) });
  setAccountHome(undefined);
  expect(readDevinSwitch()).toEqual({ on: false, path: "~/.stratum/config.toml", problem: "this test has no account folder" });
});

it("asks the system for the account's folder, not HOME or STRATUM_CONFIG_FILE", async () => {
  const elsewhere = join(root, "elsewhere");
  mkdirSync(join(elsewhere, ".stratum"), { recursive: true });
  writeFileSync(join(elsewhere, ".stratum", "config.toml"), ON);
  vi.stubEnv("HOME", elsewhere);
  vi.stubEnv("STRATUM_CONFIG_FILE", join(elsewhere, ".stratum", "config.toml"));
  expect(readDevinSwitch()).toEqual({ on: false, path: file });
  // The same question to the real system: HOME moves homedir(), and does not move userInfo().
  const system = await vi.importActual<typeof import("node:os")>("node:os");
  if (process.platform !== "win32") expect(homedir()).toBe(elsewhere);
  expect(system.userInfo().homedir).not.toBe(elsewhere);
});

it("is refused with words in a project's stratum.toml, and allowed in the person's file", () => {
  const project = join(root, "project");
  mkdirSync(project);
  put(ON);
  const load = () => loadStratumConfig({ projectRoot: project, agent: "devin", env: { STRATUM_CONFIG_FILE: file } });
  expect(load).not.toThrow();
  writeFileSync(join(project, "stratum.toml"), ON);
  expect(load).toThrow(/\[protectedRoots\] is not allowed in a project stratum\.toml; only the person can set it/);
});

it("warns in words a person can act on", () => {
  expect(DEVIN_UNPROTECTED_WARNING).toMatch(/can write outside the private copy, the original project included/);
});

// ── Setting ─────────────────────────────────────────────────────────────────

it("makes the file when there is none, readable only by the person", () => {
  expect(setDevinSwitch(true)).toEqual({ on: true, path: file });
  expect(devinSwitchPath()).toBe(file);
  expect(readFileSync(file, "utf8")).toBe(ON);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(root, ".stratum"))).toEqual(["config.toml"]);
});

const LOOKALIKE = '# allowDevin = false\n[learn]\nnote = "allowDevin = false"\n';
it.each([
  ["a new table after other settings", "# mine\n[sandbox]\nnetworkAccess = true # keep\n", `# mine\n[sandbox]\nnetworkAccess = true # keep\n\n${ON}`],
  ["no newline at the end", "[sandbox]\nnetworkAccess = true", `[sandbox]\nnetworkAccess = true\n\n${ON}`],
  ["Windows line ends", "# a\r\n[sandbox]\r\n", "# a\r\n[sandbox]\r\n\r\n[protectedRoots]\r\nallowDevin = true\r\n"],
  ["an empty table in the middle", "[protectedRoots] # mine\n# note\n[sandbox]\n", "[protectedRoots] # mine\nallowDevin = true\n# note\n[sandbox]\n"],
  ["false with odd spacing and a comment", "[protectedRoots]\n  allowDevin   =  false   # no\n\n[sandbox]\n", "[protectedRoots]\n  allowDevin   =  true   # no\n\n[sandbox]\n"],
  ["an inline table", "protectedRoots = { allowDevin = false }\n", "protectedRoots = { allowDevin = true }\n"],
  ["a dotted key with quotes", 'protectedRoots."allowDevin" = false\n[sandbox]\n', 'protectedRoots."allowDevin" = true\n[sandbox]\n'],
  ["the same words in a comment and a text", `${LOOKALIKE}[protectedRoots]\nallowDevin = false\n`, `${LOOKALIKE}${ON}`],
  ["the table's name in a comment", "# [protectedRoots]\n", `# [protectedRoots]\n\n${ON}`],
])("changes only the switch: %s", (_name, before, after) => {
  put(before);
  expect(setDevinSwitch(true).on).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(after);
});

it("switches off again without touching the rest, and leaves a file that already says so alone", () => {
  put("# top\n" + ON + "# end");
  setDevinSwitch(false);
  expect(readFileSync(file, "utf8")).toBe("# top\n[protectedRoots]\nallowDevin = false\n# end");
  const before = lstatSync(file, { bigint: true });
  setDevinSwitch(false);
  expect(lstatSync(file, { bigint: true }).ino).toBe(before.ino);
  rmSync(file);
  setDevinSwitch(false);
  expect(existsSync(file)).toBe(false);
});

it("keeps the file's rights, and a link stays a link", () => {
  const real = join(root, "dotfiles.toml");
  writeFileSync(real, "# mine\n");
  chmodSync(real, 0o640);
  mkdirSync(join(root, ".stratum"));
  symlinkSync(real, file);
  setDevinSwitch(true);
  expect(lstatSync(file).isSymbolicLink()).toBe(true);
  expect(readFileSync(real, "utf8")).toBe("# mine\n\n" + ON);
  expect(statSync(real).mode & 0o777).toBe(0o640);
});

it.each([
  ["broken TOML", Buffer.from("[sandbox\nx = 1\n")],
  ["a wrong value", Buffer.from('[protectedRoots]\nallowDevin = "yes"\n')],
  ["another key in the table", Buffer.from("[protectedRoots]\nallowClaude = true\n")],
  ["bytes that are not text", Buffer.concat([Buffer.from("# caf"), Buffer.from([0xe9]), Buffer.from("\n")])],
])("refuses with words and leaves the file alone: %s", (_name, bytes) => {
  put(bytes);
  expect(() => setDevinSwitch(true)).toThrow(/config\.toml was not changed: .+ Correct the file by hand and try again\./s);
  expect(readFileSync(file).equals(bytes)).toBe(true);
  expect(readdirSync(join(root, ".stratum"))).toEqual(["config.toml"]);
});

it("sets nothing but true or false", () => {
  expect(() => setDevinSwitch("true" as never)).toThrow(/can only be set to true or false/);
  expect(existsSync(file)).toBe(false);
});
