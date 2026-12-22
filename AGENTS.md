# hyperagent

hyperagent orchestrates the projects beside it. Peers are Claude Code (or codex, freebuff, opencode) sessions hosted by airc (`airc/`, built here as `build/ccbridge`) and driven through the `hyperagent` MCP server (`build/hyperagent mcp`, tools in `src/mcp/schema.hpp`).

## Build and test

- `cmake -S . -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build --parallel`. Targets: `hyperagent`, `ccbridge`, `install_unit`, `update_unit`, `fake_claude`. Dependencies come from vcpkg (manifest baseline in `vcpkg.json`).
- The default build type is -O0 and makes the journal tools about 14x slower; use Release for MCP or GUI work.
- `ctest --test-dir build --output-on-failure`. The shell parity tests (`orch_launch`, `idle_reap`, `follow_transcript`, `watch_start`, `fresh_session`) run only on POSIX and take `HYPERAGENT_BUILD=<build dir>`.
- Heavy builds and browser runs go through the gate: `node scripts/gate-ticket.cjs run <owner>-<part> -- <command>`. Set `GATE_EXPECT_MB` for a light one.
- Windows (x64-windows-static, MSVC) is built by CI only. Platform differences sit behind `src/core/platform.hpp`.
- Scratch and witness output goes under `HYPERAGENT_SCRATCH` (default: the sibling `tmp` directory) or `HYPERAGENT_WITNESS_DIR`.

## Gate

`scripts/gate-ticket.cjs` is the only gate. Peers, `tools/start-window.sh`, `scripts/cycle.cjs` and the witnesses `scripts/gate-*.witness.cjs` use it. Tickets live in `tmp/gate/tickets-<hostname>` and history in `tmp/gate/history.jsonl`; each sandbox prunes only tickets whose pid namespace it can see. A ticket re-reads its flags from disk at every grant, so an edit to a queued ticket takes effect. Heavy windows are admitted by learned peak memory per label and project.

## Stdout and MCP

- In `hyperagent mcp` stdout is the JSON-RPC channel. Tool handlers never print to stdout; only the launcher and diagnostics write to stderr.
- Tools outside the synchronous set run on worker threads, so responses to concurrent calls arrive in completion order; ids correlate them.
- At EOF in-flight tools get a 2 s grace before cancellation.
- MCP completion refs name only prompts and resource templates, so `completion/complete` completes tool arguments (`name`, `names`, `project`, `peer`, `session_id`, `spec`, `queue`) by argument name under any ref. Peer completions list the saved peers (peers file) before other projects, so the 100-value cap never drops a saved peer.
- A background turn is an MCP task: `instruct` and `resume_project` accept `task` on `tools/call`, the turn_id is the taskId, and `turn_result` stays an alias. `tasks/result` returns the same text a `wait: true` call returns. `tasks/cancel` stops following the turn within 0.5 s and releases the session lock, but ccbridge has no keypress channel, so the peer finishes its own turn in the pane; send the next prompt after that turn ends.
- `ask_owner` asks by `elicitation/create` only when the client declared `elicitation` in initialize; a decline, a cancel, an error or no capability appends one ledger line to `specs/decisions.md` instead.
- `stop_peer` during an outstanding background turn: airc keeps the turn's WebSocket open after `DELETE /sessions/{name}`. The turn polls the hub every 5 s (`hub_stopped` in `src/orch/turn.cpp`) and ends as `stopped`, releasing `.orch/locks/<name>.lock`.
- Closing the MCP stdin leaves the ccbridge running. Stop it by the PID in `$ORCH_HOME/server.pid` and its children, never by name.

## airc coupling

- A Claude turn ends at the `system`/`turn_duration` transcript record.
- `GET /sessions` reports `alive`, `busy`, `cwd`, `harness`, `clients` and `pane_tail`. The probe requires the `Server: ccbridge` header and a JSON object.
- The WebSocket client uses `mode=tagged` and `kinds=text,tool,you`: `t:` text, `u:` tool name, `y:` echoed prompt, `e:` turn end; an empty frame means the session died.
- airc's claude reader stitches text blocks only within one poll, so a message whose blocks land in different polls shows only the tail of the second block.
- Trust: immediately before launching a Claude peer (unless `--no-trust`), orch sets `projects[<cwd>].hasTrustDialogAccepted` (both the given and the real path) in `$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json`, written through the symlink with a staged rename. It is set at launch and not earlier because a running Claude session rewrites that file from memory and drops a flag set before. A dialog still open is detected in the pane and reported.
- Enter: a WebSocket text frame that is exactly `\r` presses Enter without a paste. The claude templates wait `submit_delay` 0.3 s between the paste and Enter.
- Hub readiness: a hub types queued prompts once a ready marker is on the pane and the pane's letters have not changed for 1 s. A hub not ready within 60 s keeps checking and types its queue when the pane becomes ready; before this, such a hub kept every later prompt in its queue forever while the pane sat at an empty input.
- Bridge sockets: a hub's websocket is read from the moment it is accepted, and text that arrives before the hub is bound is held and handed to the hub when it binds. Beast's idle timeout counts only reads, so an unread socket was closed 60 s after accept; a resumed session that takes longer to load (a 500 MB transcript takes 2 to 5 minutes) lost its prompt that way, on the first launch and on the relaunch. The pty child marks every inherited descriptor above 2 close-on-exec, because a harness that inherited the bridge's sockets kept a closed websocket established, so orch never saw the close.
- A hub whose PTY died counts as absent and is recreated on the next launch.
- `claude-fable` launches `claude` from its own template with the model supplied per launch.

## Session journal and watch

- Every frame of a turn is appended to `.orch/projects/<slug(cwd)>/<session>.jsonl` (slug: non-alphanumerics become `-`). Records carry `ts`, `epoch`, `agent`, `harness`, `cwd`, `session`, `kind`. Kinds: `instruct`, `you`, `text`, `tool`, `raw`, `result`.
- The writer binds to a real session id (resume id, live `launch_args`, or the newest transcript in the cwd). Before binding it writes `peer-<name>.jsonl`, which is renamed on bind.
- Output with no job attached (an autonomous turn, or the rest of a turn whose job timed out) is journaled by the transcript follower. Every `hyperagent mcp` and `hyperagent watch` runs it once a second; the process holding `$ORCH_HOME/locks/follower.lock` follows and the others retry. It reads at most 64 MB per peer per tick and saves its consumed offset per session in `$ORCH_HOME/follow/<session>.json`; a finished job raises that offset to the transcript end, so a later follower resumes after a stall without repeating a job's records. Until 2026-12-15 only `hyperagent watch` followed, so with no watch running bevy's turn after its job timed out (01:47 UTC) went unjournaled for 1.5 h while its pane showed the report.
- A turn's returned text is its last response block (text after the last tool frame). `last_response` rebuilds it from deltas.
- Journals are keyed by the real directory: the journal directory is the slug of the resolved cwd (symlinks followed), so `/workspace/bevy` and `/data/workspace/bevy` share one journal, and `scripts/cycle.cjs` resolves the same way. Claude sessions of a cwd are listed under both the given and the real path's transcript directory, and a followed session whose transcript lives under another project directory (a session started under an alias and later resumed) is found by its id across the whole transcript store.
- Delivery: a prompt counts as started when its `you` echo, a text frame or a tool frame arrives. A fresh hub is sent the prompt only after its pane shows idle input and has settled for 2 s (up to 300 s), and orch reads the websocket while it waits. The retry clocks start when the pane is first seen idle and settled after the send, so a session still loading is never resent to, relaunched or declared undelivered; only `--timeout` ends that wait. Once ready, while the turn has not started and the pane is idle and settled: after 12 s orch presses Enter when the input line holds text, else sends the prompt again (2 tries); 75 s after readiness it relaunches once with `--resume` of the bound session, and if that also fails the turn ends `undelivered` (exit 3) with the pane tail. A websocket closed before the turn starts is reopened (2 tries) while the hub is alive. A session at its auto-compact threshold still writes the prompt's user record at submit, before compacting, so its echo is not delayed. A busy pane, or a queued-messages hint while busy, means the prompt waits behind a running turn and is not resent. `orch prompt --session <id>` reuses an alive hub already launched with `--resume <id>` (same model) instead of relaunching it, since a relaunch reloads the whole transcript. The result carries `delivery`: `sent`, `submitted`, `resent` or `relaunched`. `cycle.cjs sent` reports DELIVERED only when the prompt's own turn shows a `you`, text or tool record or an acked result, else `NOT STARTED (<status>, acked=false)`.
- `build/hyperagent watch` emits one line per finished turn, with the whole last response. The `result` record is the trigger; a busy-to-idle pane change is the second; `--idle` (default 20 s) is only a fallback for peers with no journal. `gone` fires when a live peer disappears.
- `build/hyperagent open` sets `MCP_TOOL_TIMEOUT` to four hours (and `MCP_TIMEOUT` to 60 s) only when unset, so one call can collect a long turn.

## Project discovery and resume

- Candidates are the immediate subdirectories of `ORCH_PARENT` (default: the parent of this project), excluding this project and hidden directories. A directory counts when it is a git worktree or holds a project marker (`AGENTS.md`, `CLAUDE.md`, `package.json`, `CMakeLists.txt`, `Cargo.toml`, `src/` and similar).
- `.orch/state.json` keeps each project's cwd, harness, model, session and touched time. An unqualified resume prefers the ledger's session over the newest transcript.
- Resume retires any live hub, restarts airc if down, and asks airc for a hub with `resume=<id>` (or `continue=1`). The channel binds to that exact session and starts at its end.
- `fork` keeps the source session and records the new id in the ledger.
- Codex and freebuff need their own CLI login before a peer can run.
- Bridge port: `ORCH_PORT` (default 8787) is the configured port. When it is held by something that is not the bridge, `ensure_server` binds the next free port (up to +100). Every bridge start records its port in `$ORCH_HOME/server.port` (the configured port too), and every client (CLI, MCP server, watch, `scripts/cycle.cjs`) reads the port from that file before `ORCH_PORT`, so a CLI run with another `ORCH_PORT` still talks to the bridge the MCP server started instead of starting a second, empty one. Stopping the bridge removes the file; a bridge that no longer answers is replaced and the file rewritten.
- One prompt per peer at a time, enforced by `.orch/locks/<name>.lock` (flock). The holder writes `<name>.holder` (pid, pid namespace, command, since) and removes it on release. A turn waiting for the lock prints the holder once on stderr, `instruct`/`resume_project` return `state: waiting_for_lock` with `waiting_for_lock` and `lock_holder`, `turn_result` reports both until the lock is taken, and a cancelled turn stops waiting. A holder in another pid namespace (a dispatcher's earlier tool sandbox, for example) cannot be seen or stopped from here and does not appear in `/proc/locks`; its lock is released only when that process exits. 2026-12-14: an `orch prompt gm` started under `timeout 2400` from an earlier tool sandbox held gm.lock while the MCP server's two gm resumes waited silently for it with no hub, no claude and state `running`. Two peers must not share a cwd: the Claude channel binds to the newest transcript in a project directory.
- The owner's peer model is `claude-haiku-5-5` for every peer (owner, 2026-12-13), except bevy, oscraft and gm, which run `claude-opus-5-6` (owner, 2026-12-22; needs Claude Code 2.1.354 or later, where the `opus` alias resolves to it), and mc-420, which runs `claude-opus-5-6` (owner, 2026-12-22). The peer list's `model` field holds each peer's model, and the dispatcher passes it on every `resume_project`. A model change applies at the next launch, or at once through `/model` at a turn end.

## Remote peers

- The technique is sharesies' (`scripts/remote`, `sharesies` pinned to a tag): the host's DHT key pair and the invite seed live in `$ORCH_HOME/hosted/<name>.json` (0600), the invite is `<seed>.<host key>`, the guest key pair is derived from the seed, and the HyperDHT firewall admits only that key. The invite stays the same across restarts until `host-peer --new-invite`.
- `host-peer` ensures its own bridge, accepts folder trust, then execs `remote-peer.mjs host`. Per stream it admits only `GET /sessions` (answered by itself with this peer's entry, keyed by the caller's `as`), `DELETE /sessions/*` and `/ws`, rewriting session, harness and cwd to its own; anything else is 403 and request bodies are refused. Before a `/ws` that would launch a claude hub it reruns `host-peer --trust-only`.
- The controller keeps invites only in `$ORCH_HOME/remotes.json` (0600). The first call for a remote name starts `remote-peer.mjs connect` (port in `$ORCH_HOME/remote/<name>.port`, log beside it), one protomux link over one DHT connection, one channel per local TCP stream. `ccbridge::fetch_sessions_for(name)` reaches only that peer's bridge; `fetch_sessions` merges every reachable remote, and the follower reads only the local bridge.
- A remote peer's local cwd is the stand-in `$ORCH_HOME/remote/peers/<name>`: its transcript is on the host, so its journal stays `peer-<name>.jsonl`, `list_project_sessions` lists nothing for it, and `resume_project` without a session id continues the host's last conversation.
- `tests/remote_peer.sh` runs both sides on this machine over the public DHT and exits 77 when `scripts/remote/node_modules` is missing. On this host the shared npm cache served a stale `ws` packument (ETARGET ws@8.23.1); `npm install --prefix scripts/remote --cache <fresh dir> --prefer-online` installed it.

## Shipped layout and release

- An archive holds `bin/hyperagent`, `bin/ccbridge`, `share/ccbridge/{templates,web}`, `share/hyperagent/gui/public`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md`, `README.md`, `docs/`, `scripts/` and `tools/`. `core::paths` treats the executable as shipped when `<exe>/../share/hyperagent/gui` exists.
- `hyperagent setup` writes the install manifest, the MCP registration and the state directories; `hyperagent doctor` verifies them.
- `.github/workflows/release.yml` runs five build legs (one per target) and a publish job. Both macOS legs run on `macos-15-intel`; the arm64 leg cross-compiles with `CMAKE_OSX_ARCHITECTURES=arm64` and checks the binary with `lipo -archs`, because the hosted macOS arm64 pool repeatedly left that leg unacquired and cancelled (runs 48854632403, 48859981451). Publish verifies all five archives and checksums before writing `manifest.json` and `SHA256SUMS`, and skips a duplicate same-SHA run. A failed or cancelled leg skips the publish; rerun that job.
- `tools/ship-witness.sh BUILD_DIR` installs a build into scratch and runs setup, doctor and the red-check.

## GUI parity

- `hyperagent gui` (default port 8790) serves the journals and `orch-gui` server log over SSE. Its C++ server mirrors the removed Python server: Python `json` parsing (NaN, Infinity, lone surrogates), HTTP/1.0 header order, and `/api/reload` `change` events.
- Parity fixture: `tests/fixtures/gui/`. Drop `src == "airc/server"` from both sides, then compare `json.dumps(records, indent=1)` with `expected-snapshot.json`.
- Client assets are vendored under `gui/public/vendor` (webjsx, htm; MIT) with no build step.

## Host facts (this sandbox)

- Chromium aborts when its HOME is not writable. Browsers go through the gm wrapper at `/config/.local/bin/chrome` (sets `--no-sandbox`, HOME under `/workspace/tmp/gm/chrome-home`). Never launch `/usr/bin/chromium-browser` directly.
- The per-user inotify limit is 128 instances. `scripts/gate-wake.cjs` polls every 2 s when it cannot watch.
- C++ dependencies come from the vcpkg checkout at `/workspace/tools/vcpkg`; there is no root (sudo is blocked), so `build/` is configured with that toolchain file.
- sqlite.org answers 502 through the network proxy; the same sqlite-autoconf archive with a matching SHA512 sits at fossies.org/linux/misc/, and vcpkg accepts it once placed in its downloads directory.
- `mv` is uutils coreutils 0.12.0: `-h` prints help and exits 0 instead of preserving a symlink, so rename helpers try `mv -T` or remove the destination first.
- Rust builds go through sccache (`RUSTC_WRAPPER`, cache at `/config/.cache/sccache`). Cargo goes through the slot shim `/config/.local/bin/cargo`.
- A reboot can remove `/config/.gmnew`, the no-sandbox chrome wrapper and peer folder-trust entries. Recreate them; only `/workspace` persists.
- GitHub pushes authenticate through gh: `git -c credential.helper= -c credential.helper='!gh auth git-credential' push`.
- `node scripts/cycle.cjs` prints `api=404` for the bare API root probe; that proves the network answers and is not a failed call.
- Another sandbox mounts `/workspace` at `/data/workspace` and runs its own hyperagent and gate, with tickets under its own hostname.
- Peers, the ccbridge server and gate ticket owners run inside the dispatcher session's sandbox (bwrap --die-with-parent), so a dispatcher session restart ends every peer turn and orphans every gate ticket; the gate drops foreign-namespace tickets after GATE_FOREIGN_SILENT_S (600 s).


## Host facts: caches and scratch

- /data/cache is a btrfs subvolume mount (@cache) that is read-only on this host, so it cannot hold new caches. /data/workspace persists across sandbox restarts and is where persistent caches go (tools/cache). /config is the sandbox home and is wiped by restarts.
- Caches a restart loses live in /workspace/tools/cache (sccache, zig, ccache, the cargo registry). The old paths /config/.cache/sccache, /config/.cache/zig, /config/.cache/ccache and /config/.cargo/registry are symlinks into it. After a restart run `bash /workspace/hyperagent/scripts/restore-caches.sh`; it recreates the links and the npm `prefer-offline` setting, and is safe to rerun.
- sccache hit rate counts per server lifetime, so a fresh server shows 0 hits. Identical compiles do hit (checked for C from a different directory). Misses come from: `-g` compiles (DWARF embeds the working directory, so copies of one tree never share, and SCCACHE_BASEDIRS does not fix it); Rust workspace path crates (the source path is in the metadata hash, so copies never share); bin, proc-macro and incremental crates (never cached). Keep one checkout per tree to get sharing.
- Scratch build outputs (target/, build/) older than a day with no open handle and no gate ticket reference are regenerable and may be removed.

- This host has GPUs: an NVIDIA GeForce RTX 3060 Laptop (`nvidia-smi`) and an AMD Radeon 680M (the first `vulkaninfo` device), with an X display at `:1`. A GPU capture or timing never waits for the owner: run it through the gate and log which adapter rendered.

- GPU in browsers: playwriter gets the AMD 680M in hardware by default; for the NVIDIA RTX 3060 set GPU_CHROME_ICD=/etc/vulkan/icd.d/nvidia_icd.json on the launch (headed, DISPLAY :1), and log the adapter that rendered. `npm run webgpu` in the playwriter-project checkout proves the adapter is hardware.
- An unwritable `$HOME/.config/chromium` (a root-owned one appears after some restarts) makes every direct Chromium launch die with `chrome_crashpad_handler: --database is required` and no DevTools port; `scripts/restore-caches.sh` moves it aside.
- On this host the tool caches live under /config/.cache/tools (scripts/restore-caches.sh with HYPERAGENT_CACHE set); /workspace does not exist here.
- /tmp on this host is a 7.5 GB tmpfs, so files left there take RAM and swap. Scratch, browser profiles and build trees go under /data/workspace/tmp; anything in /tmp older than a day and held open by no process is regenerable and may be removed (2026-12-14: 2,023 stale entries, about 2.1 GB, including 40 leftover chrome-profile-zt-* directories, were removed).

GitHub Actions is where builds and checks run (owner, 2026-12-14): bevy, gm, pw and oscraft are public repositories, so their standard Linux runners have 4 vCPUs and 16 GB of memory with no minute limit, against this host's 15 GB shared by every peer. The local gate remains for windows that need this host.

This host has two GPUs a browser can use (owner, 2026-12-14: "we should have access to both gpus, we dont need software chromium"): NVIDIA GeForce RTX 3060 Laptop at /dev/dri/renderD128 (vendor 0x10de) and AMD at /dev/dri/renderD129 (vendor 0x1002), with the desktop display at DISPLAY=:1.0 and its cookie at /data/cache/srt-desktop/instances/desk1/xauth. Browser witnesses that render (WebGPU, WebGL, frame captures) run here on the real GPUs through the gate, not in software Chromium on Actions; GPU_CHROME_ICD selects the NVIDIA driver (pw docs/CI.md). Non-rendering builds and tests stay on Actions.
- The dispatcher's ccbridge on port 8797 is started from the repository root with CCBRIDGE_TEMPLATES=/data/workspace/hyperagent/airc/templates; without it the bridge loads no harness templates and every peer launch ends at once as stopped.
- This host has one Wi-Fi radio (wlp4s0, on `moon`, 2.4 GHz channel 11). A second managed interface on that radio that scans for an access point on another channel cut wlp4s0 to 50% packet loss at ~1.4 s RTT (2026-12-21). The internet link itself measured ~150 KB/s down that day.
- Peer sessions run with no-new-privileges, so sudo fails inside a peer. The dispatcher's session has sudo. A peer step that needs root (DHCP on 67, TFTP on 69) is launched by the dispatcher as `sudo systemd-run --unit=<name> --collect /bin/sh <script> …` (a 644 script fails with status 203/EXEC), and stopped with `sudo systemctl stop <name>`.
- The dispatcher's shell can create user and pid namespaces (`unshare --user --map-root-user --pid --fork` works there). A peer sandbox cannot: a user namespace fails with ENOSPC, and a pid namespace alone fails with EPERM. A witness that needs a second namespace is run from the dispatcher's shell (2026-12-21).
- eno1 (r8169, PCI 0000:03:00.0) runtime-suspends while it has no link (power/control=auto). On 2026-12-21 it had been suspended for 6.2 days when a netboot session began. A netboot session sets /sys/bus/pci/devices/0000:03:00.0/power/control to `on` first.
- The netboot Pi 4 (e4:5f:01:53:f0:ef) on eno1 loads its kernel and initramfs over TFTP with ip=192.168.137.100, then its userland takes DHCP 192.168.137.132. aloop answers `status` on UDP 4445 there, `image/aloop-reboot.js` (mc-420) reboots it over UDP 4446 with the [remote] token from mc-420's config/aloop.conf, and sshd listens on 22. Restarts are the dispatcher's and mc-420's to drive, never the owner's (owner, 2026-12-22); a hang in the initramfs is the one state only a power cycle clears, so the image must reboot itself out of it. Root SSH reads its password from /config/.secrets/aloop-pi.pass (mode 600, written 2026-12-22; it matches the ROOT_HASH image/lib-boot-tree.sh sets), through SSH_ASKPASS or mc-420's tools/pi-window/pi-password.js, never a command line; the host key changes on every netboot, so use a throwaway known_hosts.
- Claude Code on this host is the npm global install (/data/cache/npm-global, installMethod global, autoUpdates false). Its updater runs `npm install -g` with a deadline. On 2026-12-21 the 2.1.354 linux-x64 tarball (~150 MB) took 1057 s to download over the WAN, the updater killed npm with SIGTERM before it installed, and `claude doctor` reported install_failed. The download had already reached the npm cache, so the next `npm i -g @anthropic-ai/claude-code@2.1.354` (23:55 UTC) installed in under a minute. `scripts/update-claude-code.sh [version]` does an update with no deadline: resumable curl download, sha512 check against the registry, `npm cache add`, then the install from the cache.
