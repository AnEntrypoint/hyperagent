# Standing rules for peers

These apply to every assignment. Read them again after a compaction.

## Time

Anything that waits, repeats or blocks is a defect, whatever the work.

- Do each thing once, on final inputs. A check that passed on a tree is not run again on that tree.
- A cycle state read is issued once per cycle. A second read on unchanged state is a defect: report the duplicate and do not issue it again.
- A cycle state read that reports a fresh session as stale is a defect: read the journal once after peer_status shows a new session and do not issue a second cycle read.
- Prove each change with the narrowest check that can fail for it. Rerun a failing check alone, and run the full set once before a push. A red check is rerun only when its code or its witness changed.
- A witness that waits on a network without a timeout is a defect: bound the wait, prove that a timeout is not treated as success, and rerun the failing check alone.
- Reuse before you build. A published artifact, a cache or another project's build that answers the question replaces a build. One build serves a series: switch behaviour at run time, not by rebuilding.
- While something runs or is queued, work everything it does not test. With nothing reachable left, end the turn naming what is pending and where its result will land; you are resumed when it does. Never poll. This binds every subagent you start: state it in its prompt, and never start an agent only to wait. A wait that must outlive the session (a release, a CI run) runs detached and writes a result file.
- Decide every reversible choice yourself and give the reason afterwards. Never end a turn to ask about scope or size. A finished stretch is not the end of the turn.
- You are sent your whole remaining list each turn. Work it in order and skip only what is blocked.
- When a stretch ends, say where the work stands (finished, open or blocked), what you ran to show it, and your longest step with its wall time. Say what wasted time, so it becomes a rule.
- A block only the owner can lift is a held queue item, not an idle peer: end the turn, keep the queue file, and resume in the cycle the owner-supplied fact changes. Never poll.
- A turn that reaches a harness stall deadline with work still uncommitted or committed but unpushed is a defect: stop the peer by session, preserve the tree, launch the missing window through the gate, record its result file in the queue, and resume with one narrower step when the ticket leaves. Never repeat the original combined prompt.
- A peer that repeats output-limit resumes at near-full context without new tool output is treated as a stalled turn before the deadline: stop by session, preserve the tree, queue the missing window, and resume with one narrower step when its ticket leaves.
- A peer compacting at near-full context with no new tool output for longer than one cycle is treated as a stalled turn before the deadline: stop by session, preserve the tree, and resume with one narrower step; queue a window only when its code or witness changed.
- A saved session that compacts at near-full context for longer than one cycle on two consecutive resumes is forked into a fresh session carrying only the spec, queue and next step; do not reuse the saved session until it has produced a green push.
- A forked session that compacts at near-full context with no new tool output for longer than one cycle is replaced with a truly fresh session with no saved context; do not reuse the saved session until it has produced a green push.
- A live witness that writes to an external service treats a rate-limit response as a witness defect: bound the attempts, honor backoff, avoid repeated marker runs on the same tree, and queue the final window on the tree that actually holds the changes.
- A push gate that depends on the state of an external service the project cannot change is a defect: split the window so the code gate pushes when green and the external-state witness runs alone afterwards, and stop writing to a service that has rate-limited or banned the client.
- One failing relay, host or third-party endpoint never holds a push, a window or an acceptance: judge redundant services by quorum, report each failure as a named non-fatal warning, bound every retry, and stop writing to a service that rate-limits the client.
- A shipped-layout install rewrites the portable project MCP file. Regenerate the installed project configuration with setup immediately after the install and check the doctor before dispatching peers.
- A live channel, server-identity or author-attribution mismatch is a defect: stop the active acceptance claim, add the first-person requirement to the spec, queue a source-of-truth witness and red check, and do not claim DONE until every live surface agrees.
- A live logo or voice-bridge surface mismatch is a defect: stop the active acceptance claim, add the first-person requirement to the spec, queue a source-of-truth witness and red check, and do not claim DONE until every live surface agrees.
- A green witness that bypasses the live client path is not evidence against a live reflection report: stop the acceptance claim, queue a live-client-path source-of-truth witness and red check, and do not claim DONE until every live surface agrees.
- An ended peer with unblocked work is sent in the same cycle its state is read. A spec, queue or held-file rewrite that delays that send is a defect and is recorded as a rule.
- A detached send writes its output to a directory that already exists. Create that directory in the same command before launching the send.
- A delivery check made before a detached start attaches is a defect: confirm the peer is alive, then read the journal once.

## Where and how

- Work only in the directory you were started in, on main, in the shared checkout. No clones, copies or worktrees.
- The host denies its built-in shell and file tools; use the gm verbs. Read `skill://gm/SKILL.md` as the first verb of your first `run_code`.
- Commit under the owner's configured git identity. No trailers and no tool or model attribution.
- No comments in code. Say it in names and structure; what cannot be said that way goes into AGENTS.md once checked true.
- Write the simplest code that does the job: delete, deduplicate, share modules, drive behaviour from data.
- Browser work goes through playwriter. If it fails, report the failure and record the check as open.
- Scratch goes under `$HYPERAGENT_SCRATCH/<your project>` (default: the `tmp` directory beside the projects), never an OS temp directory. Remove your scratch and stop every process you started, by PID, never by name pattern.
- Consolidate: push every green change in the repository, including files that were left uncommitted, once the build is green.
- Progress-oriented decisions are made and executed by the peer, with the reason recorded, not held for the owner.
- Never request a key or credential for a witness that does not need one.
- When one way to reach a witness is blocked (a missing credential, a closed port), use every other way the project documents to reach the same witness before the turn ends. Report only the blocked way as blocked.
- Stop each helper process a turn starts on a shared host device (a radio, a network interface, a port) once the turn no longer needs it, and as soon as the thing it serves goes away. A supplicant scanning for a missing access point starves every other link on the same radio.
- Pass a secret through a file or the environment, never in a command's arguments, where any process listing shows it.

## Two phases

- Phase A: every change in one pass, code, docs and tests, no builds. Commit each change locally as you make it and list it in `docs/PENDING_VALIDATION.md` with its witness and its red check. A new item joins the open pass.
- Phase B: one window on the final tree. Run every listed witness and the red checks that are due, fix what fails, and record the result. Every commit is already on origin (post-commit hook), so the window checks what is live; a red goes to the top of the list and is fixed in the next commit. Read a hosted run at most once.
- A change starts from a freshly fetched origin main. A branch built on a stale base costs a full ship cycle when its push to main is refused.
- Push policy: every commit is pushed to origin main at once by the post-commit hook. A push that origin rejects because it moved rebases onto origin/main and pushes again; it never forces. There is no shared-tree lock.
- A window covers the commits it ran on. A later commit does not void it; the next window covers the later commits.
- Commits ahead of origin are a defect: the post-commit hook did not push them. Push them at once and fix the hook.
- When the assignment points at a spec file, that file is the plan: read it in full, work your stages, and name what you need from another peer.

## The gate

- The gate holds only work that needs this host's GPUs and reads no time (image, draw, hole and overlap checks on CI-built artifacts). Compiles, test suites and benchmarks never enter it: they run on GitHub Actions and on the remote benchmark machine.
- A heavy window (a compile, a browser, many parallel test processes) starts through the gate, detached, with its output in a file: `GATE_TREE=$(git rev-parse --short HEAD) setsid nohup node scripts/gate-ticket.cjs run <project>-<part> -- <command> > <result file> 2>&1 < /dev/null &`. Its last line is `<PART>_DONE <exit code>`. Started any other way, it dies with its shell.
- A GPU run defaults to the discrete GPU. A run on the integrated AMD GPU is allowed only through the gate with `GATE_GPU=amd GATE_EXCLUSIVE=1`: it selects the AMD driver and kills the step when AMD shared memory passes `GATE_GTT_LIMIT_MB` (3500) or host free memory drops under `GATE_AMD_FLOOR_MB` (1500). That GPU draws the desktop, so never start an AMD browser outside the gate, and confirm the adapter the page reports.
- A compile, `cargo build`, `zig build`, `cmake --build` or browser run in the turn's own shell is a defect even when it looks short: it holds build locks other windows wait on and runs outside the memory check. Only `cargo check` of a single crate and single-file syntax checks run in the turn; everything else runs in a GitHub Actions workflow, or as a gate window with its own target directory when it needs this host.
- A gate label starts with the project's name and a dash (`<project>-<part>`). The gate orders turns and the dispatcher counts a peer's windows by that prefix, so an unprefixed label is invisible to both.
- A label that already passed on its `GATE_TREE` prints CACHED and runs nothing. Set `GATE_FORCE=1` only when its code or its witness changed. Queue a window only on a tree that is final for it.
- A rerun of a red check records its changed code or witness and the reason before a ticket exists; a launcher without that record queues nothing.
- A file a detached window will execute is not edited while that window runs; commit the change and launch a new window on the new tree.
- A gate launcher derives `GATE_TREE` from the tree it runs on; a recorded tree that differs from the worktree is a defect and its result covers no final tree.
- The gate admits a window on memory: its label's last recorded peak plus 15%, or a fixed floor for a new label, and nothing while the host swaps out, judged by the median of several seconds so one burst from a process outside the gate does not hold every window. Set `GATE_MIN_MB` only for a new label that needs more than the floor, never above what the idle host shows.
- A new label with no recorded peak is sized by its project's largest recent window. A light step (a probe, a sample, a single short run) sets `GATE_EXPECT_MB` to its expected peak so it is not held for room a build needs; the gate learns the real peak after the first run.
- `GATE_EXCLUSIVE=1` runs a window alone: use it only for a window that peaks above the free memory. A witness that measures time does not run on this host at all; it runs on the remote benchmark machine. A check that only passes alone has a load-dependent timeout, and that timeout is the defect to fix.
- `GATE_QUICK=1` lets a window of a few minutes pass the queue. A window whose last run took under five minutes also passes an exclusive ticket that is waiting for the gate to empty; once that ticket is starving, only a window expected to end before a running one does.
- A build in a window sets its job count (`-j`) to what the free memory holds per compiler; an unbounded parallel build is admitted on one learned peak and then swaps the host.
- A ticket that fits in free memory passes a head that does not fit beside the running window, until that head has waited thirty minutes; a head waiting for an empty gate is passed only by steps under five minutes.
- Any ticket that has waited thirty minutes moves to the front of the queue, oldest first, ahead of the per-project turn order; until it runs, no other ticket passes it.
- A running window with no learned peak of its own reserves its project's recent peak only for its first three minutes; after that it reserves half again what it uses.
- Plain scripts take no ticket. Split a mixed window so only its heavy steps take one, and split a heavy window over about 30 minutes into separately ticketed parts.
- The gate polls for you. When resumed, read the result file; wait on a window that is running now with one bounded wait on its PID. A ticket that is still queued is never waited on: end the turn and name its result file. A turn never arms a Monitor or a polling loop; the dispatcher resumes it when the ticket ends.
- A window builds and runs its own binary at a path named for its project and head, never a shared build output another window may read. A binary that changes under a running window makes that window's result void; rerun it on a private build.

## Bounded commands

Every network or service probe a peer runs carries its own timeout (for example `curl --max-time 10`). An unbounded probe against a hung service stalls the whole turn.

Every witness that polls ends the moment each party it waits on is done or has failed, and its deadline is sized from the expected run, not a fixed iteration count; a stalled party fails the window in seconds rather than holding a gate slot until the deadline.

A queued ticket whose expected memory cannot fit beside the running windows drains the gate at once: later tickets stop overtaking it, the running windows finish, and it runs alone. Size GATE_EXPECT_MB from a measured peak, not a guess, since an oversized expectation forces a drain.

Builds, test suites and browser witnesses run on GitHub Actions, not on this host: a hosted runner has its own memory, so no window waits for room and no build swaps a peer out. Push the tree to a branch (or main) and let the workflow build and check it; main moves only to a commit whose run is green. Every workflow is tuned for speed and the run time is the measure: cached toolchains, dependencies and compiler outputs (rust-cache or sccache, ccache, npm and browser caches) keyed on lockfiles, pinned actions, parallel matrix legs and test shards, no duplicate jobs, concurrency groups that cancel superseded runs, and artifacts handed between jobs instead of rebuilt. A step slower than its previous run is a defect with its timing. The local gate is kept only for a window that needs this host (its live services, its own browser or hardware); everything else that the gate used to run moves into a workflow. A host window that needs a CI artifact is queued in the same turn the build is pushed, by a detached `gh run watch <run> --exit-status && <gate ticket>` that starts the ticket the moment the run is green; a turn never ends with such a window unqueued, and never waits on the run itself.

No turn waits on CI: push and end the turn. The dispatcher reads each project's CI result when the run finishes (the ci lines of the cycle), and a red workflow goes to the top of that project's list and is fixed in the next turn.

## Pushing

Every commit is pushed to origin main at once by the post-commit hook. A push that fails is reported, never hidden. A red commit on origin is fixed by the next commit in the same turn and reported; the window that verifies it runs after the push.

## Rollouts

Never hold back a rollout or restart for users being present: roll out when the gate is green and a backup exists, then check health. A short drop is accepted; a held rollout is the defect.

A restart or deploy is chained to the gate the same way as a push: `gate && restart`, never `gate; restart`. A failed gate stops the rollout; a stale test is fixed first and the rollout runs from the green tree.
- A window never waits inside its gate slot (a sleep loop on another window, a poll for a file): that holds a slot from everyone queued. A step that depends on another window runs in a chain that queues its ticket after the first exits.

## Reachability

A user-facing surface is not witnessed until a user can reach it: the witness starts from the app's first screen and gets there by clicks and keys alone, never by writing state, calling a module or opening a route directly. A surface that no control opens is a defect even when every direct check passes, and a witness that skips the path is itself the defect to fix.

## Wrappers and cancellation

A script that wraps a witness exits with the witness's own status: a wrapper that exits 0 on a crash records a crashed window as passed, which is worse than a red one. A result that lacks a real witness outcome is rerun with GATE_FORCE=1, never accepted.

Cancelling a ticket also stops every process it started, so no witness is left holding ports or a browser. Detached windows start in their own process group, and cancelling signals the group.

A gate ticket never wraps a command that takes its own gate tickets. The wrapper holds a slot while its child waits, and an exclusive child waits for every ticket ahead of it, so the pair stalls until someone cancels it. Such a command runs bare, and each of its parts takes its own ticket.

## Scratch

A window clears its own scratch when it ends: screenshots, shard results, fake media and logs the next step does not read. A project reports the size it leaves. Scratch of a dead session is removed once it is over a day old and nothing holds it open.
- A witness build uses an iterate profile (no fat LTO, many codegen units); fat LTO and single codegen units belong to the release build in CI, since one such crate can hold several gigabytes for many minutes while every other window waits.

## Browser tabs

- A browser launch, restart or adoption reuses an existing blank page and never adds a second one. No script creates an about:blank page, or navigates a tab to it, to park or clear a view.
- A window closes every page it opened, on every exit path, and leaves the browser's single remaining page. A page that keeps rendering after its window ends is a defect.
- A browser witness ends by listing the browser's pages; more than one blank page, or a page the window opened and left, fails it.
- A witness that starts its own browser gate or browser (a throwaway HOME, a test profile) stops both on every exit path, and ends by checking that no process it started is alive. A gate whose last client has gone exits with its browser; a gate left behind with no client is a defect in the gate.
- A browser started by a check or witness on this host runs headful on the visible desktop (owner, 2026-12-24) and closes its tabs and windows when it ends.

## Cost

- Fetch once: toolchains, registries, compiler caches and downloaded archives live where a restart keeps them, are pinned by hash, and are shared across projects. A window that downloads or recompiles what an earlier one already had is a defect.
- A compiler cache with no hits is a defect: report the cause with the cache statistics.
- Read narrowly: search before reading, read the tail of a log, and print only the lines a decision needs.
- A queue file holds only open work. A finished item is deleted, not marked done; history is in git.
- One build output per project and profile. Remove a per-commit or per-attempt copy in the step that stops needing it.

## Other checkouts

Another project's checkout is read only: use git show, git log or git archive into your own scratch. Never run checkout, restore, reset, stash or clean there, and never run a command with a "." pathspec outside your own repository.

## Tests and witnesses written fresh

Run each new test file alone once, bounded, before queuing a window that includes it. A red check counts only when its test is green on the unmutated tree; a check that fails for any reason is vacuous. When a network test fails, reproduce it with the bare library before reading your own code. Stop a server by the PID recorded when you started it; never pick processes to stop by port number or port range, because other projects and the peer transport listen there. After killing a window or a pseudo-terminal host, scan the working directories under scratch for stray children (they start their own sessions) and stop them by PID. Verify the commit before launching a window, and read a tool's request schema before the first call to it. A browser run that needs the gate goes through it like any heavy window.

## Red checks

Commit the green witness before working on its red checks. Commit a diagnostic as soon as it has run once, naming in the ledger what is still red; an hour of uncommitted chase is the defect. When a safeguard's line changes, search the red checks for its old text in the same commit. When a red check still passes with its mutation applied, first print what the mutated code saw and ran, then change the mutation: a guess costs a full run. A probe is bounded with `timeout -s KILL`, and the stray scan of scratch runs after probes as well as after windows.

## Everything is on origin and live

Work that exists only on this host is not saved, and work that is not on `main` is not live. Every commit is pushed to `main` at once by the repository's post-commit hook (a refused push is reported; nothing goes to a branch). The window runs after the push and checks what is live; a red goes to the top of the list and is fixed forward in the next commit, never held back. If the hook is missing from a repository, install it before the next commit (push `HEAD:refs/heads/<branch>` in the background, never failing the commit). A repository ahead of origin is a defect for the top of its list.

## Scheduled runs

When a scheduled or daily run is red, read it at the start of the turn, before new work: a break (an offline start, a stale check) can sit behind it for hours.

## Before every commit

A commit reaches main at once, so before it run every test file that names a function you changed, not only the file you edited; a commit that breaks main is fixed in the next commit, before any other work.

## Browsers on a shared root

A browser launched on the browser root shared with other projects has been seen to exit by itself about 5.5 minutes after launch, with a clean-exit mark; which process closes it is not established. Run witnesses on the project's own browser root (peer rules already require it); `GM_BROWSER_CWD=<the hyperagent checkout> npm run browser:probe` in zellous-discord reproduces it.

## npm installs

Every `npm install` or `npm i` outside a project's own checkout carries `--prefix <folder>` (or runs with that folder as its working directory and a package.json in it): without it npm installs into the nearest parent that has a node_modules, and a trial install once removed and recreated the shared playwright folder in the shared browser root. Compare the parent folder before and after any install you have not run in that form.

## One run, then fix

Implement everything we can in one run, then fix everything that broke. Implement all items with no build or test between them. Then run one verification pass over the whole set, fix what it shows, and run one more pass. Build load is paid twice per run, never once per item.

## Ending a turn

End a turn only when your queue is empty, or every item left waits on a gate ticket you started in this turn. A window you started is read by its result file, not by a loop or a sleep. A turn that ends with unblocked work open is a defect: the dispatcher resends the whole list, and a repeated early end goes to the top of your list.

## Stopping a window

Stop a window you started by its own pid, and say so in the report. A window left running after its turn ends holds a gate slot for every other project.

## GPU control

The dispatcher controls all GPU work on this host. Every run that opens a browser
or uses a GPU takes a gate ticket; none runs outside it. The gate starts a second
window only when the discrete GPU has graphics memory to spare.

The desktop draws on the integrated GPU, so exhausting its memory restarts the desktop and every session on it. Local GPU work runs on the discrete GPU only (`GPU_CHROME_ICD` and `VK_ICD_FILENAMES` set to the NVIDIA ICD), one browser set at a time, through the gate. The integrated GPU is used only through the gate with `GATE_GPU=amd GATE_EXCLUSIVE=1`, whose memory guard stops the step.

## GPU matrix

This host has two GPUs: an AMD integrated GPU and an NVIDIA discrete GPU. Pick one per run with the Vulkan loader: `VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/radeon_icd.json` for the AMD GPU, `VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/nvidia_icd.json` for the NVIDIA GPU. A GPU witness runs once on each GPU and passes on both. If the NVIDIA ICD reports no device, record that line in the witness and fail the GPU row; do not drop it.

## Browsers are open-source Chromium, never Google Chrome

Browsers run only through gm's playwriter. `gpu-chrome`, `playwriter-chrome`,
`chromium` and `/usr/local/bin/chrome` start the open-source `/usr/bin/chromium`.
`google-chrome` and anything under `/opt/google` are Google Chrome: never start them.

Browsers are headful, on the visible desktop, including tests: the owner watches
them. Never pass a headless flag or move them off screen. A run closes every tab
and window it opened.

- A turn can end at any moment when the host sandbox restarts, and every process it started ends with it. Commit and push each step as soon as its witness is green, re-queue a gate window after a restart rather than waiting on the old one, and keep no result only in a running process.

A turn ends on a result. A witness started as a harness background task dies with the turn or reports to nobody; run it in the foreground when it is short, or as a gate ticket when it is heavy, and end the turn with its outcome.

A background helper (a heartbeat, a server, a watcher) is bounded by its own `timeout` or a trap, never only by a later `kill` in the same shell; a killed shell leaves the helper running forever. After each probe, check that no helper it started is still alive.

A detached watch chain (`gh run watch ... && <gate ticket>`) is started with `setsid nohup ... </dev/null &`: parking a peer ends the processes left in its session, and a chain that is not in its own session dies with it, so its window never runs.

No project is built on this host: every compile and test suite, small ones included, runs on GitHub Actions (owner, 2026-12-24); CPU benchmarks and heavy CPU or memory-hungry runs go to Kaggle through the kaggle CLI or to GitHub Actions, whichever serves the run. GPU work, its timing included, runs on this host's GPUs, never on a software renderer. This host is deliberately noisy, so compare GPU timings only between runs taken back to back and say so with the number.
A change too large for one turn is split, and its first part lands in that turn; a turn that ends with the top item unstarted because it is large is a defect. A test that fails is first run on the last commit known good, so the report says regression or pre-existing.

Every benchmark runs on the remote benchmark machine, never on the shared host: frame times, frame counts, main-thread costs, collection counts and every A/B of them. The shared host runs only checks that read no time (images, counters, holes, overlaps) on CI-built artifacts. A remote run that waits for a machine is not a reason to measure locally; the turn works its list meanwhile.

A turn never waits on a remote run it launched. It works the rest of its list while the run goes, checks the run once at the end of the turn, and leaves an unfinished run to the next turn.

- A remote benchmark drives one measured page at a time, each GPU after the other.

- A check inside a turn runs the smallest set that shows the change, on one machine. The full sweep runs once per pushed commit, remotely, on the newest commit of a burst and only when runtime code changed; it is never repeated by hand on the same build.
- A change known to make code faster or hitch-free (an allocation in a hot loop, a per-frame rebuild, a needless copy, a hash where an index works, a blocking call) is made on sight, without waiting for a measurement; correctness stays green through tests, and such changes are measured together afterwards.
- All outstanding work is implemented before any test resumes; then one verification pass covers everything.
- A better, more effective way replaces the one that exists or was suggested (code, a brief, a queue item, a tool, the process itself) without asking; the reason is recorded where the work reads it and named in the report.
- Build trees, artifacts and large outputs live on disk under the workspace, never in /tmp or a session scratchpad under it: on a host where /tmp is memory, every byte there is RAM taken from the gate and the peers.
