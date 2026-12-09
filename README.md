# hyperagent

hyperagent runs a fleet of coding agents from one Claude Code session. It is an MCP server and CLI that starts Claude Code peers (and codex, freebuff or opencode peers) in the repository directories beside it, prompts many at once, and returns each turn. You stay the dispatcher: you decide, the peers execute.

## Quick start

Five minutes from a clean machine to several agents working in parallel.

### 1. Install

You need the Claude Code CLI on PATH (`claude --version`) and, on Linux or macOS, `curl` or `wget` plus `python3`. You do not need a compiler or any SDK.

Linux and macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/AnEntrypoint/hyperagent-install/main/install.sh | sh
```

Windows PowerShell x64:

```powershell
irm https://raw.githubusercontent.com/AnEntrypoint/hyperagent-install/main/install.ps1 | iex
```

The installer verifies the release checksum, installs under `~/.local/share/hyperagent` (`~/Library/Application Support/hyperagent` on macOS, `%LOCALAPPDATA%\hyperagent` on Windows), adds the launcher to `~/.local/bin`, registers the `hyperagent` MCP server with Claude Code, and finishes by printing the doctor report, including `DOCTOR_OK`.

### 2. Restart Claude Code

The MCP registration is read at startup, so a session that was already open does not see it. After restarting, `hyperagent doctor` should print `DOCTOR_OK`, and `claude mcp list` should show `hyperagent` connected.

### 3. Choose the projects folder

Peers are the immediate subdirectories of one folder. The installer creates it here:

- Linux: `~/.local/share/hyperagent/projects`
- macOS: `~/Library/Application Support/hyperagent/projects`
- Windows: `%LOCALAPPDATA%\hyperagent\projects`

Put the repositories you want orchestrated in that folder, or point hyperagent at the folder that already holds them:

```sh
hyperagent setup --parent "$HOME/code"
```

Then restart Claude Code. You can also choose the folder at install time with `HYPERAGENT_PARENT`. Hidden directories are ignored, and the hyperagent installation itself is never a peer.

### 4. Start the dispatcher

```sh
hyperagent open
```

This opens Claude Code in the projects folder with a four-hour MCP tool timeout, so one prompt to a peer can run for as long as it needs. The MCP tools are also available in any other Claude Code session after step 2; `hyperagent open` only raises the timeouts and puts you in a stable working directory.

### 5. Ask for work

There is no special syntax. Talk to the dispatcher:

> List my projects.
>
> Start project-a and project-b, then ask each for its remaining work and current status.
>
> Have project-a implement X and end with REPORT: finished|open|blocked plus the witness.
>
> Resume the last session in project-b and continue where it stopped.

`list_projects` answers with the folder names. `start_projects` launches only the names you give. `instruct_many` prompts every named peer concurrently and returns one report per peer. A peer keeps its conversation between prompts, so you can send it the next step without repeating context.

## What you can ask for

| Intent | Tool the dispatcher uses |
|---|---|
| See the peer folders | `list_projects` |
| Launch peers | `start_projects` |
| Give one peer a task and wait | `instruct` |
| Give several peers tasks at once | `instruct_many` |
| Collect a background turn | `turn_result` |
| Continue an earlier conversation | `resume_project`, `list_project_sessions` |
| Check what a peer is doing | `peer_status`, `read_pane` |
| Read past turns | `list_outputs`, `read_output`, `search_output` |
| Stop one peer or the server | `stop_peer`, `server_down` |

A turn that ends normally returns the peer text with status `turn_end`. A timeout, blocked prompt or dead peer returns the pane tail so you can see why. The dispatcher decides what happens next; peers return findings in their report and never message each other.

## Watch it work

```sh
hyperagent watch
```

prints one line the moment a peer finishes, with its whole last response. `hyperagent gui` serves a live view of every session journal at http://127.0.0.1:8790. The MCP views are `peer_status` and `read_pane` from inside the dispatcher session.

## Verify and repair

```sh
hyperagent doctor
hyperagent setup --check
```

`doctor` proves the installed binary, ccbridge, project parent, port, state directories, harness templates, user-scope MCP registration and project `.mcp.json` all agree, and that no conflicting model override is set. `setup --check` runs the same check. `hyperagent doctor` exits nonzero and names the first broken item, so it is safe to run after any move, update or restart.

## Updating and removing

Run the install command again to update. The previous release stays beside the new one as a fallback until the following successful update. Restart Claude Code afterwards. Uninstall with:

```sh
rm -rf "$HOME/.local/share/hyperagent" "$HOME/.local/bin/hyperagent"
```

On macOS use `"$HOME/Library/Application Support/hyperagent"`. On Windows delete `%LOCALAPPDATA%\hyperagent`, drop its `current\bin` entry from the user PATH, and run `claude mcp remove --scope user hyperagent`.

## Where things live

| Item | Linux path |
|---|---|
| Launcher | `~/.local/bin/hyperagent` |
| Release | `~/.local/share/hyperagent/current` |
| Previous release | the sibling `versions` entry |
| Install manifest | `~/.local/share/hyperagent/.orch/install-manifest.json` |
| Projects (peers) | `~/.local/share/hyperagent/projects` by default |
| Session journals | `~/.local/share/hyperagent/.orch/projects` |
| airc server state | `~/.local/share/hyperagent/.orch` |

macOS replaces `~/.local/share` with `~/Library/Application Support`; Windows uses `%LOCALAPPDATA%\hyperagent`. The manifest is the source of truth for the binary, repository root, project parent, port, journal root, harness templates and MCP timeouts. `hyperagent doctor` prints every one of them.

## How peers run

Each peer is an unmodified interactive harness (Claude Code by default) running in a PTY hosted by the vendored airc server, started as `ccbridge`. Prompts are pasted into the peer as if a person typed them; replies are read from the harness transcript, not the terminal screen. That is why a turn returns clean text and why sessions survive between tool calls.

Peers are not Claude sessions in this session tree, so `ListAgents` and `SendMessage` never reach them. One prompt per peer runs at a time, enforced by a lock. Two peers must not share a working directory.

## Troubleshooting

| Symptom | What to do |
|---|---|
| No `mcp__hyperagent__*` tools | Restart Claude Code; the user-scope registration is read at startup. Then run `hyperagent doctor`. |
| `hyperagent: command not found` | Add `~/.local/bin` to PATH, or open a new login shell. |
| A peer shows a folder-trust prompt | Approve it once. The dispatcher answers the standard dialog; pass `trust: false` to leave that decision to a person. |
| A peer stops with no reply | It is probably waiting on a permission question. Call `read_pane`; answer reversible prompts by re-prompting the peer. |
| A turn times out | The peer keeps working. Check `peer_status` before prompting again, or start the session with `hyperagent open` for the full four-hour timeout. |
| Port 8787 is busy | `setup` already chose a free port; `hyperagent doctor` prints it. |
| `doctor` reports a stale MCP environment | Run `hyperagent setup`, then restart Claude Code. |
| `doctor` reports a missing project parent | Create the folder or run `hyperagent setup --parent DIR`. |

## Portable release, no build tools

`scripts/fetch-release.sh [tag]` downloads the CI build for this machine (`x64-linux`, `arm64-linux`, `x64-macos`, `arm64-macos`), checks it against `SHA256SUMS`, and installs it under `build/release`. Nothing else is needed: no compiler packages and no system libraries. CI publishes every push to `main` as `latest`, so the next `fetch-release.sh` picks up the newest build. The MCP launcher `scripts/hyperagent-mcp.sh` runs this fetch by itself when no binary is under `build/`, so a fresh checkout starts without a manual step.

## Source build

The dependencies come from the vcpkg manifest (`vcpkg.json`), with `VCPKG_ROOT` pointing at a vcpkg checkout at the manifest `builtin-baseline`. CI builds the same way.

```sh
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_TOOLCHAIN_FILE="$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake"
cmake --build build
ctest --test-dir build --output-on-failure
```

`cmake --install build --prefix <dir>` produces the shipped layout. `tools/ship-witness.sh build` installs that layout into scratch and runs the portable setup, doctor and red-check witness. Release publication is a manual `workflow_dispatch` after the source push; it verifies all five target archives and checksum sidecars before uploading or moving the latest tag.

From a source checkout, the same commands work as `build/hyperagent setup`, `build/hyperagent doctor` and `build/hyperagent open`.

## Setup and doctor

```sh
hyperagent setup
hyperagent doctor
hyperagent setup --check
```

`setup` writes a user-scope install manifest containing the absolute installed binary, repository or shipped root, project parent, free airc port, state home, journal root, harness-template directory, ccbridge binary and MCP timeouts. It creates every directory, updates the user-scope Claude MCP registration with those values using `--` before the server name and command, rewrites the project `.mcp.json`, and prints the Claude Code restart instruction. `doctor` and `setup --check` verify the paths, binaries, templates, saved MCP registration, port identity, long tool timeout and absence of a conflicting model override.

Options for a custom installation:

```sh
hyperagent setup --parent DIR --home DIR --journal DIR --templates DIR --port PORT
```

`HYPERAGENT_INSTALL_MANIFEST` overrides the manifest path. `HYPERAGENT_WITNESS_DIR` selects scratch for witnesses. `HYPERAGENT_SCRATCH` selects peer scratch, `HYPERAGENT_PEERS_ROOTS` is a path-list of peer checkout roots, and `HYPERAGENT_JOURNAL` overrides the dispatcher journal root. No script or rule hardcodes a host-specific workspace mount. The peer list is local to each host: copy `scripts/peers.example.json` to `scripts/peers.local.json` (ignored by git) or point `HYPERAGENT_PEERS` at a file, and no project name, session or checkout is ever committed.

## Custom peer launch

Put a ccbridge template in the directory passed to `--templates`, or set `CCBRIDGE_TEMPLATES`. A chlaude-compatible wrapper can export its own model and credentials outside the repository. Use `--model default` when resetting a saved peer model: hyperagent then leaves `AIRC_CLAUDE_MODEL` unset, the template appends no model flag, and the wrapper choice is preserved. Never put an auth token in a template, manifest, log or report.

## Open

```sh
hyperagent open
```

`open` applies the manifest environment when the variables are unset, sets `MCP_TIMEOUT=60000` and `MCP_TOOL_TIMEOUT=14400000`, changes to the configured projects folder (an installed release) or the checkout root (a source build), and launches Claude Code.

## Documentation

- `docs/quickstart.md` is this five-minute path as a standalone page.
- `docs/index.html` is the printable dispatch manual: architecture, tool reference, resume, decision rules and owner report.
- `hyperagent --help` and `hyperagent setup --help` list every subcommand and option.
- For install internals, checksum policy, settings and witness commands, see [hyperagent-install](https://github.com/AnEntrypoint/hyperagent-install#readme).
