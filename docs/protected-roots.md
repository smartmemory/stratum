# Protected project folders (STRATUM_PROTECTED_ROOTS)

A host that lets agents work in a private copy of a project can name the original here. Stratum then starts an agent only in a way that keeps the agent's own commands and file edits out of those folders.

One limit to know first: Claude's file edits are checked by path before and after the write. An edit that races with a folder being swapped for a link is detected after the write, not prevented. The run then fails and names the folder to check.

```sh
STRATUM_PROTECTED_ROOTS='["/path/to/project"]'
```

The value is a JSON list of absolute paths to folders that exist. An empty value, broken JSON, a relative path or a missing folder stops the run before it starts, and the message names the setting. Without the setting nothing changes for any agent.

## What each agent does

| Agent | With the setting |
|---|---|
| Claude, foreground and background | Commands run in Claude's own sandbox. A check looks at every file edit. |
| Codex, foreground and background | Runs through `codex exec` in Codex's own sandbox. Its only writable places are the working folder and the temp folders. |
| Codex background through `app-server` | Refused. It has no way to leave out saved Codex rules. |
| Devin | Refused. On a Mac its sandbox lets a command open an app, and that app can write anywhere. The person can allow it, see "Allowing Devin". |
| Any agent type added later | Refused until it is listed in `ts/src/connectors/protected-work.ts`. |

A run is also refused when its working folder overlaps a protected folder, when Codex is given full access or a writable folder outside its working folder, and when the system does not start the agent's sandbox. It is also refused when a folder it may write holds the person's own `~/.stratum/config.toml`, because the agent could then change the settings of the next run. Those folders are the working folder, `TMPDIR`, the temp folder of the Stratum process, `/tmp` and, on a Mac, the account's temp folder. If the file or its folder is a link, the link and the place it finally leads to count. A chain of links, or a link in a folder further up, is followed to its end only. A link in the middle of such a chain is not checked, so an agent that may write where it lies could point it at another file. Keep every link on the way to that file out of the temp folders and the working folder. And it is refused when Stratum's own run folder, or the folder for Claude's session index (`DETACH_CLAUDE_INDEX_DIR`), lies in a protected folder. Both are under the home folder unless a host moves them. Paths are compared by the folder they lead to, so links and letter case make no difference.

On Linux both sandboxes need the right to make namespaces, and Claude also needs `bubblewrap` and `socat` installed. A container with default limits does not give that right. On Docker it needs `--security-opt seccomp=unconfined --security-opt systempaths=unconfined`. Without it the run stops with a message before the agent starts.

One Linux setup is refused although Claude itself could work there: an administrator names `bubblewrap` with the managed setting `sandbox.bwrapPath` and the program is not on `PATH`. The try before the start looks only on `PATH` and says that `bubblewrap` is not installed. Put `bwrap` on the `PATH` of the Stratum process, for example with a link in `/usr/local/bin`. `sandbox.socatPath` plays no part in that try.

Before the agent starts, Stratum tries the sandbox with one small command and two throwaway folders in the temp folder. The command must be able to write in the first and must fail to write in the second. For Codex this is the same program with the sandbox mode and network of the run, and the temp folders closed. For Claude it is the system's sandbox program with limits of the same kind, because Claude's own can only be seen inside a session. Nothing is written into the project or the copy.

- **The try fails:** the run stops before the agent starts, and the message says what happened.
- **The try takes longer than 20 seconds:** a slow machine is not refused. Stratum writes a warning and starts the agent. The agent's own sandbox is still required.
- **The run is cancelled:** a foreground run ends the try at once.
- **Background Codex** is started by name, so it needs `codex` on `PATH`. The program that comes with Stratum's packages is not used there, and the message says so.

A file edit that Claude aims outside its copy is refused and Claude is told where to work. The run goes on and counts. It fails only when an edit finished outside the copy, because then something may have changed.

## Allowing Devin

Devin is off by default. A person can allow it in their own Stratum config file:

```toml
# ~/.stratum/config.toml
[protectedRoots]
allowDevin = true
```

What this gives up: **a command run by Devin can write outside the private copy, the original project included.** On a Mac this is proven. On Linux Stratum has no sandbox for Devin, so a protected run does not start it there, with or without the switch.

- **Only this file counts.** It is read from the home folder the system has on record for the account. `HOME` and `STRATUM_CONFIG_FILE` do not move it. A project's `stratum.toml` with this table is refused, and flows and calls have no field for it.
- **Anything but `true` is off.** That covers a missing file, a broken one and a wrong value. The message says which file was read and what is wrong with it.
- **It is for Devin alone.** Claude, Codex and later agent types keep their rules, and so does the Codex `app-server` refusal.
- **The other checks stay.** Devin runs in its own sandbox as it does without the setting. Full access, a working folder that overlaps a protected folder and extra writable folders outside the working folder are refused. An extra writable folder needs a full path without `..`.
- **The run says so.** Its result, `telemetry.runner`, the background record, the `bg_started` answer, each poll, each answer to a cancel (`cancelled`, `already_complete`, `already_error`) and the data of a failed run or a failed start carry `writeProtection: { "status": "off", "reason": "devin-allowed-in-user-config" }`. A run without this field either kept the protection or was not asked to have one. The answer `not_found` cannot say it, because there is no record to read. Notices on the way do not carry it either: the note to a peer that a run is idle, `agent_started` and the other progress notices, and the list of foreground runs. Read it from the result, the background record or a poll.
- **Who can write the file:** you, and every program that runs as you without a sandbox. A protected Claude or Codex run cannot, because it is not started when a folder Stratum lets it write holds the file. The exception is a folder you opened yourself in your own Claude settings (`sandbox.filesystem.allowWrite`), which Stratum does not check for this file. If such a folder holds `~/.stratum`, for example because you opened your whole home folder, a protected Claude run is started and may write there. It could then allow Devin for the next run. Do not open a folder that holds `~/.stratum`. Devin can once it is allowed, because its commands can leave the sandbox.

A host can offer the switch with `readDevinSwitch`, `setDevinSwitch` and `DEVIN_UNPROTECTED_WARNING` from `dist/config/devin-protection.js`. Setting it changes nothing else in the file and refuses a file that is broken. If somebody else edits the file while it is being set, the edit is noticed when it comes before the last comparison, and nothing is written. An edit in the short moment between that comparison and the replacement of the file is not noticed and is lost. Call it only when the person asks for it and has seen the warning.

## What changes inside a protected run

- **Claude, network:** commands reach the network through Claude's own proxy, and local ports work. `curl`, `git` over https, `npm` and Node's `fetch` follow the proxy. A program that ignores proxy variables has no network. On Linux each command has its own local network, so a server from one command cannot be reached from the next.
- **Claude, commands that skip the sandbox:** commands listed under `sandbox.excludedCommands` in the user's settings are refused, because they would run outside the sandbox.
- **Codex, saved rules:** rule files (`.codex/rules`) are ignored, because Codex runs an allowed command outside its sandbox. Rules that forbid a command are ignored too.
- **Temp folders:** they stay writable, except one that holds a protected folder or lies inside one.

## An administrator's settings for Claude

An administrator can manage Claude's settings, and those win over the ones Stratum passes. Some of them switch the sandbox off without a word. So Stratum starts Claude, asks it which settings it follows, and sends the work only when the protection stands. This makes no model call.

- **Refused, and the message names the setting:** one that turns off the sandbox, its file part or its hard stop, lets commands leave the sandbox, or drops a protected folder. Also `allowManagedPermissionRulesOnly` together with commands under `sandbox.excludedCommands`, because it removes the rule that stops those commands. Also when Claude cannot say which settings it follows, for example because the managed file is broken, or gives no answer within 30 seconds. The first answer took 0.4 to 1.3 seconds on a Mac, so a busy computer has plenty of time.
- **Not refused:** any other managed setting.
- **Where a setting comes from makes no difference,** because Claude itself gives the merged answer. Tried with the real program on Linux: the managed file, the drop-in folder and a policy helper. Not tried: Mac system preferences, the Windows registry and settings fetched from the server.
- **Changes during the run:** Claude is asked again before each tool it uses. Unless the answer is clear and the protection still stands, the tool is refused, Claude is stopped and the run fails. That covers a setting that takes the protection away, an answer that cannot be read, no answer within 30 seconds, and a Claude that stops waiting for the check. Claude is stopped because a refusal can get lost, and Claude may then go ahead with the tool. The refusal is sent first and Claude is told to end right after it. In the short moment until Claude has ended, a tool whose refusal got lost could still start. A setting that arrives between that question and the end of the command is not seen.

A host with its own Claude connector gets this check from `protectedClaudeWork(...).start(query, { prompt, options })`, in place of its own call of the SDK's `query`. A host that calls `query` itself with the options from `protectedClaudeWork` has not asked: every tool is refused, `verify()` throws, and both name the missing `protection.start`. A wrapper around `query` must pass `getSettings` and `close` of the session on, and `options` must hold the `abortController` of the run. Without `close` and `abortController` Claude is given no work, because it could not be stopped. When Claude is started by the SDK itself, it can live for two more seconds after the stop. Stratum's own connector starts Claude itself and ends it at once. Call `protectedClaudeWork` once for each run: a second `start` is refused, and after a start that failed `verify()` throws and every tool is refused.

## What it does not cover

- **Reading is not blocked.** An agent can read the original project.
- **Programs you configured yourself run outside the sandbox.** These are Claude hooks, MCP servers of Claude and Codex, and the Codex notify program. They can write into the project. A repository can bring its own, so use the setting only with a repository you trust.
- **Sockets you opened yourself.** If the user's Claude settings allow the Docker socket or an extra Mac service, a command can ask that service to write.
- **Hard links.** A file in the copy that is a hard link to a file in the original is the same file. A change to one changes both. Make the copy without hard links (`git clone --no-hardlinks`).
- **A linked worktree of the protected project is not a private copy.** Commits fail there, and Claude makes an empty `.claude/.cc-writes/` folder in the project. Use a full clone.
- **Some settings of the copy stay closed to Claude's commands:** `git config`, `.git/hooks`, `.vscode`, `.claude/commands`, `.mcp.json` and `.gitmodules`. Commits, branches and package installs work.
- **An administrator's managed settings** win over what Stratum asks for. For Claude they are checked, see "An administrator's settings for Claude". For Codex they are not read.
- **Stratum's other records.** The state of flows, the list of foreground runs and the peer folders are written where the host's settings put them, by default under the home folder. That place is not checked against the protected folders.
- **Commands that Stratum runs without an agent** are not covered. These are the check and evaluation commands of a flow. The host guards them.
