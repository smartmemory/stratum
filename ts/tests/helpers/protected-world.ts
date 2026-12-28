/** A project, a private copy beside it, and stand-ins for the codex and devin programs. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setAccountHome } from "./account-home.js";

export interface ProtectedWorld {
  root: string;
  project: string;
  copy: string;
  registry: string;
  env: NodeJS.ProcessEnv;
  /** Arguments of each start of the stand-in codex, its sandbox check left out. */
  codexCalls(): string[][];
  /** Each try of the stand-in codex sandbox, as one line. */
  sandboxTries(): string[];
  /** How often the stand-in devin was started. */
  devinStarts(): number;
  /** Writes the person's own config file (a made-up account, see account-home.ts) and names it. */
  userConfig(text: string): string;
}

const FAKE_CODEX = `#!/bin/sh
if [ "$1" = sandbox ]; then
  echo "$*" >> "$CODEX_CALLS.sandbox"
  case "$SANDBOX" in
    refused) echo "not permitted here" >&2; exit 1 ;;
    hangs) sleep 60 & echo $! > "$CODEX_CALLS.pid"; wait; exit 0 ;;
    leaks) while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;
    closed) exit 0 ;;
  esac
  case "$*" in *'sandbox_mode="read-only"'*) exit 0 ;; esac
  for a; do work="$last"; last="$a"; done
  echo x > "$work/made"; exit 0
fi
{ for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\n'; } >> "$CODEX_CALLS"
cat > /dev/null
echo '{"type":"item.completed","item":{"type":"agent_message","text":"DONE"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
`;

// The sandbox itself is not under test here: the stand-in only starts the program it is given.
const FAKE_SANDBOX = `#!/bin/sh
shift 2
exec "$@"
`;
const FAKE_DEVIN = `#!/bin/sh
echo start >> "$DEVIN_STARTS"
while [ "$#" -gt 0 ]; do if [ "$1" = --export ]; then shift; out="$1"; fi; shift; done
[ -z "$DEVIN_WAITS" ] || sleep 30
[ -z "$DEVIN_FAILS" ] || { echo "devin broke" >&2; exit 3; }
cp "$DEVIN_ANSWER" "$out"
`;

/** Outside every temp folder an agent may write in, so not under tmpdir(): a run that could
 *  reach the person's own settings is refused. /var/tmp is in none of them. */
function account(cleanUp: (fn: () => void) => void): string {
  const home = realpathSync.native(mkdtempSync("/var/tmp/test_stratum_account_"));
  setAccountHome(home);
  cleanUp(() => { setAccountHome(undefined); rmSync(home, { recursive: true, force: true }); });
  return join(home, ".stratum", "config.toml");
}

export function protectedWorld(cleanUp: (fn: () => void) => void): ProtectedWorld {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "test_stratum_protected_")));
  cleanUp(() => rmSync(root, { recursive: true, force: true }));
  const [project, copy, home, bin, temp, registry] =
    ["project", "copy", "home", "bin", "temp", "registry"].map(name => join(root, name)) as [string, string, string, string, string, string];
  for (const folder of [project, copy, home, bin, temp]) mkdirSync(folder);
  writeFileSync(join(project, "draft"), "personal");
  writeFileSync(join(bin, "codex"), FAKE_CODEX);
  writeFileSync(join(bin, "sandbox-exec"), FAKE_SANDBOX);
  writeFileSync(join(bin, "devin"), FAKE_DEVIN);
  for (const name of ["codex", "sandbox-exec", "devin"]) chmodSync(join(bin, name), 0o755);
  mkdirSync(join(home, ".local/share/devin"), { recursive: true });
  writeFileSync(join(home, ".local/share/devin/credentials.toml"), 'token = "test"\n');
  const userFile = account(cleanUp), starts = join(root, "devin-starts");
  const calls = join(root, "calls");
  return {
    root, project, copy, registry,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, CODEX_HOME: join(home, ".codex"), TMPDIR: temp, CODEX_CALLS: calls,
      DEVIN_STARTS: starts, DEVIN_ANSWER: fileURLToPath(new URL("../fixtures/devin/answer.atif.json", import.meta.url)),
      STRATUM_PEER_REGISTER: "0", DETACH_CLAUDE_INDEX_DIR: join(root, "index"), STRATUM_PROTECTED_ROOTS: JSON.stringify([project]) },
    codexCalls: () => existsSync(calls)
      ? readFileSync(calls, "utf8").trimEnd().split("\n").map(line => line.split("\u001f").slice(0, -1)) : [],
    sandboxTries: () => existsSync(`${calls}.sandbox`) ? readFileSync(`${calls}.sandbox`, "utf8").trimEnd().split("\n") : [],
    devinStarts: () => existsSync(starts) ? readFileSync(starts, "utf8").trimEnd().split("\n").length : 0,
    userConfig: text => { mkdirSync(dirname(userFile), { recursive: true }); writeFileSync(userFile, text); return userFile; },
  };
}
