# hyperagent quickstart

Five minutes from a clean machine to several coding agents working in parallel.

## What this is

hyperagent turns one Claude Code session into a dispatcher. It starts peer coding agents in the repository folders beside it, sends them prompts, and returns their turns. You decide what each peer does next; the peers do the work.

## Prerequisites

- The Claude Code CLI on PATH (`claude --version`).
- Linux (x64 or arm64), macOS (Intel or Apple silicon), or Windows x64 with PowerShell.
- On Linux and macOS: `curl` or `wget`, plus `python3`.

No compiler, SDK or system library is needed.

## 1. Install

Linux and macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/AnEntrypoint/hyperagent-install/main/install.sh | sh
```

Windows PowerShell x64:

```powershell
irm https://raw.githubusercontent.com/AnEntrypoint/hyperagent-install/main/install.ps1 | iex
```

The installer verifies the release checksum, installs a versioned release, adds `hyperagent` to the user PATH, registers the MCP server with Claude Code, and ends with the doctor report (`DOCTOR_OK`).

## 2. Restart Claude Code

The MCP registration is loaded at startup. Restart any open session, then check:

```sh
hyperagent doctor
```

`DOCTOR_OK` means the binary, ccbridge, project folder, port, templates and saved MCP registration agree.

## 3. Choose the projects folder

Peers are the immediate subdirectories of one folder. The installer creates a default:

- Linux: `~/.local/share/hyperagent/projects`
- macOS: `~/Library/Application Support/hyperagent/projects`
- Windows: `%LOCALAPPDATA%\hyperagent\projects`

Put your repositories there, or point hyperagent at the folder that already holds them:

```sh
hyperagent setup --parent "$HOME/code"
```

Restart Claude Code after changing the folder. Each non-hidden subdirectory becomes a peer named after it.

## 4. Start the dispatcher

```sh
hyperagent open
```

Claude Code starts in the projects folder with a four-hour MCP tool timeout. The MCP tools are also present in any Claude Code session after step 2.

## 5. Ask for work

Talk in plain language:

> List my projects.
>
> Start project-a and project-b, then ask each for its remaining work and current status.
>
> Have project-a implement X and end with REPORT: finished|open|blocked plus the witness.
>
> Resume project-b where it stopped.

The dispatcher picks the right MCP tool. `instruct_many` prompts peers concurrently and returns one report per peer. Peers keep their conversation between prompts.

## Watch it work

```sh
hyperagent watch
```

prints one line when a peer finishes, with its whole last response. `hyperagent gui` serves a live view at http://127.0.0.1:8790.

## If something is wrong

| Symptom | Fix |
|---|---|
| No hyperagent MCP tools | Restart Claude Code, then `hyperagent doctor`. |
| `command not found` | Open a new login shell, or add `~/.local/bin` to PATH. |
| A peer waits silently | It is probably at a permission prompt; ask the dispatcher to read the pane and answer. |
| Port 8787 busy | Setup already chose a free port; the doctor report prints it. |
| Doctor complains about the project parent | Create the folder or rerun `hyperagent setup --parent DIR`, then restart. |

## Next

- `docs/index.html` - the full dispatch manual: tools, resume, decision rules, owner report.
- `README.md` - install internals, source build, custom harness templates, environment variables.
- `hyperagent --help` - every subcommand and option.
