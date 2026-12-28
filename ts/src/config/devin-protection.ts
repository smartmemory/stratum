/**
 * The person's own yes to Devin while STRATUM_PROTECTED_ROOTS is set.
 *
 *   [protectedRoots]
 *   allowDevin = true
 *
 * Read only from the config file in the account's real home folder. A call, a project's
 * .mcp.json or a wrapper script can move STRATUM_CONFIG_FILE and HOME, so neither is asked.
 */
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { readConfigFile } from "./index.js";

const TABLE = "protectedRoots";
const KEY = "allowDevin";

/** What a person gives up with the switch. Every place that offers it shows these words. */
export const DEVIN_UNPROTECTED_WARNING =
  "A command run by Devin can write outside the private copy, the original project included. " +
  "On a Mac this is proven: Devin's sandbox lets a command open an app, and that app can write anywhere. " +
  "On Linux Stratum has no sandbox for Devin, so a protected run does not start it there, with or without this switch.";

export interface DevinSwitch {
  /** True only for a readable file that says exactly `allowDevin = true`. */
  readonly on: boolean;
  /** The file that was read. */
  readonly path: string;
  /** Why the file could not be followed. The switch is off then. */
  readonly problem?: string;
}

/** The account's own config file, as the system knows the account. */
export function devinSwitchPath(): string {
  return join(userInfo().homedir, ".stratum", "config.toml");
}

// ── Reading ─────────────────────────────────────────────────────────────────

type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table => typeof value === "object" && value !== null && !Array.isArray(value);
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The value in a parsed file, undefined when it is not there. Throws on anything unexpected. */
function valueIn(config: Table): boolean | undefined {
  if (!Object.hasOwn(config, TABLE)) return undefined;
  const table = config[TABLE];
  if (!isTable(table)) throw new Error(`${TABLE} must be a table`);
  const other = Object.keys(table).find(key => key !== KEY);
  if (other !== undefined) throw new Error(`unknown config key ${JSON.stringify(`${TABLE}.${other}`)}`);
  if (!Object.hasOwn(table, KEY)) return undefined;
  if (typeof table[KEY] !== "boolean") throw new Error(`${TABLE}.${KEY} must be true or false`);
  return table[KEY];
}

function readText(path: string): string | undefined {
  const file = readConfigFile(path);
  if (file.kind === "error") throw new Error(file.message);
  return file.kind === "text" ? file.text : undefined;
}

/** Never throws: whatever is wrong with the file, the answer is "off" and why.
 *  `path` is for a host's own tests. A run always asks for the real file. */
export function readDevinSwitch(path?: string): DevinSwitch {
  let file = path ?? "~/.stratum/config.toml";
  try {
    file = path ?? devinSwitchPath();
    const text = readText(file);
    return { on: text !== undefined && valueIn(parse(text)) === true, path: file };
  } catch (error) {
    return { on: false, path: file, problem: reason(error) };
  }
}

// ── Setting ─────────────────────────────────────────────────────────────────

/** The file without the switch, to prove that a change touched nothing else. */
function rest(config: Table): Table {
  const { [TABLE]: table, ...others } = config;
  const { [KEY]: _switch, ...kept } = (table ?? {}) as Table;
  return Object.keys(kept).length ? { ...others, [TABLE]: kept } : others;
}

/** Every text that might be the file with the switch set. The parser picks the right one,
 *  so a look-alike in a comment or a string is never taken for the setting. */
function* changes(text: string, on: boolean, present: boolean): Generator<string> {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const line = `${KEY} = ${on}`;
  if (present) {
    for (const match of text.matchAll(/allowDevin["']?[ \t]*=[ \t]*(true|false)/g)) {
      const end = match.index + match[0].length;
      yield text.slice(0, end - match[1]!.length) + String(on) + text.slice(end);
    }
    return;
  }
  for (const match of text.matchAll(/^[ \t]*\[[ \t]*["']?protectedRoots["']?[ \t]*\][^\r\n]*/gm)) {
    const end = match.index + match[0].length;
    yield `${text.slice(0, end)}${eol}${line}${text.slice(end)}`;
  }
  yield `${text}${text === "" || text.endsWith("\n") ? "" : eol}${text.trim() === "" ? "" : eol}[${TABLE}]${eol}${line}${eol}`;
}

function edited(text: string, on: boolean): string {
  const before = parse(text);
  const now = valueIn(before);
  if ((now ?? false) === on) return text;
  for (const next of changes(text, on, now !== undefined)) {
    let after: Table;
    try { after = parse(next); } catch { continue; }
    if (isDeepStrictEqual(rest(after), rest(before)) && valueIn(after) === on) return next;
  }
  throw new Error(`the place of ${TABLE}.${KEY} in it was not recognised`);
}

/** Writes beside the file and moves it into place, so a crash leaves the old one whole. */
function replaceFile(path: string, before: string | undefined, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // A link (dotfiles) stays a link: its target is what gets replaced.
  const target = lstatSync(path, { throwIfNoEntry: false }) ? realpathSync.native(path) : path;
  const mode = before === undefined ? 0o600 : statSync(target).mode & 0o777;
  const temporary = `${target}.${process.pid}.new`;
  try {
    writeFileSync(temporary, text, { mode, flag: "wx" });
    if (readText(path) !== before) throw new Error("it was changed by somebody else in the meantime");
    renameSync(temporary, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Turns the switch on or off in the person's config file. Call it only on the person's own
 * action, with DEVIN_UNPROTECTED_WARNING shown. Everything else in the file stays byte for
 * byte. A file that is broken, or that cannot be changed safely, is refused and left alone.
 */
export function setDevinSwitch(on: boolean, path: string = devinSwitchPath()): DevinSwitch {
  if (typeof on !== "boolean") throw new Error(`${TABLE}.${KEY} can only be set to true or false`);
  try {
    const before = readText(path);
    if (before !== undefined && !Buffer.from(before, "utf8").equals(readFileSync(path))) throw new Error("it is not valid UTF-8 text");
    const next = edited(before ?? "", on);
    if (next !== (before ?? "")) replaceFile(path, before, next);
  } catch (error) {
    throw new Error(`${path} was not changed: ${reason(error)}. Correct the file by hand and try again.`, { cause: error });
  }
  return readDevinSwitch(path);
}
