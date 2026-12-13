# Keep managed session recovery on the terminal's machine

Kavex can restore a workspace even when its agent process is gone. Exact session
capture and managed replay belong to a machine-side supervisor so they can work
with any layout and while the Kavex window is closed. Automatic replay requires an exact reference from the running agent's
own callback. A person can also save an explicit reference for manual use. The terminal's core decides whether it
can restart the supervisor in the same kept terminal.

## Enrollment and ownership

**Settings > Recovery > Open Recovery** opens a shipped mod that reads status
and records the person's decisions. **Enable recovery** opts this
computer's connected core into new supported Kavex launches. Added machines
need an installed and verified helper on that machine and have no managed setup
in this change. Existing commands such as `space.new`, `tab.new`, `pane.split`
and `terminal.open` can enroll a supported `argv`. The internal launch seam
probes the version and launch mode and rechecks the executable selected by the
staying shell. A refusal keeps the original launch path, including a refusal
after the shell has handed the launch to the helper. A split, or
`terminal.open` beside a pane, keeps its direct launch: the shell only hands
the agent to the helper, and the pane still closes when the agent exits.
Commands typed directly in a shell follow the agent's own behavior.

`<appHome>/recovery-machines.json` records enabled state and absolute Node,
runtime and database paths per core ID. Setup verifies Node.js 22.13 or later
with `node:sqlite` and stages an immutable, content-addressed bundle under
`<appHome>/recovery-runtimes/` with the shipped `stage.cjs`. At start, Kavex
compares each enabled core's bundle with the shipped helper files and stages
the shipped ones when they differ, keeping the database and enabled setting.
Turning **Save sessions** off and on also stages them.
A **Resume** click whose enrolled helper predates click-to-resume also stages
the current helper for future launches, keeping its database and enabled
setting. Existing supervisors and replay records keep referring to their
original bundle.

The machine-local `kavex/session-recovery/recovery.sqlite` database lives under
`%LOCALAPPDATA%` on Windows and `$XDG_STATE_HOME` or `~/.local/state` on Unix by
default. It holds exact session records, generation and attempt state, and the
policy revision for each core. An optional location records the original
space ID, tab ID and display path. The database also keeps the launch
folder and supported profile paths for manual selection. Both additions
are nullable so previously staged helpers can still use the database. A terminal label carries the enrollment ID. The
legacy `kavex.session` labels continue to serve usage and notes, as in ADRs
[0002](0002-codex-and-pi-report-their-own-session.md) and
[0004](0004-antigravity-reports-through-its-title-command.md). Recovery adds no
public core API, machine-layout field or `settings.json` key.

## Capture and replay

The 31-family command registry describes how to build exact resume commands
when given a trustworthy locator and a supported launch context. Managed
capture additionally requires a producer that can identify the session in that
invocation. The profiles with producers are narrower.

| Agent and launch profile | Managed recovery capability |
| --- | --- |
| Pi 1.7.0 interactive TUI | A launch-local extension records the saved session file and profile. Matching saved cwd and verified session transitions qualify it for same-terminal replay with a compatible core. Switch, fork and reload fence the previous record. |
| Claude Code 2.1.332+ in 2.1, supported interactive flags | An inline hook reports startup, resume and clear. Windows needs a direct executable. |
| Codex CLI 0.172+ in 0.x with the approved Kavex hook | Managed launches use local `--no-daemon` mode. The hook checks the UUID against the rollout path and profile. From 0.177, ordered callbacks track subsequent thread starts. |
| Antigravity CLI 1.4.4+ in 1.x with titles enabled | The Kavex title bridge reports the selected conversation and launch directory. |
| OpenCode V1 1.19.6 private interactive TUI | The TUI overlay follows root session changes in the same client and folder. Attached servers and custom stores cannot establish ownership this way. |
| Cursor and Copilot | When the CLI advertises support, a fresh interactive start uses an agent-created chat ID or an explicit new UUID. These are manual selections. |
| Other launchers with a known exact command | A plain launch can save its placement for later manual ID or file selection. Exact command arguments must round-trip through the registry. Unsupported options and unknown launchers keep their ordinary behavior. |

The helper never stores the raw prompt or arbitrary command flags. Manual
selection requires a matching core, enrollment and displayed revision.
References supplied without a lifecycle callback cannot follow a later
in-agent switch and never arm managed replay. The agent keeps its native
restart channel. DeepSeek's profile shell still owns its environment scrub.

For supported managed invocations, the supervisor owns the native replay
record and hands the agent a separate invocation-bound report credential. It
uses the core's inherited `OSC7577_TOKEN` as positive evidence of native
support. Released herdr-core 0.1.22 lacks that capability. The upstream
development build at `9b1208b513ec9390d7007a186767121cdbe996fb` reports the same
version and implements it. Capability comes from the terminal environment.
Exact capture and manual copying can work with the released core. Unmanaged
Pi, Crush and Hermes may report their own native records, outside this policy.

### Abrupt terminal loss and observed shutdown

The core can park a kept terminal by hanging it up before persisting its
last signed command. For a verified managed session the supervisor preserves
that command across a hangup. Clean exit disarms it. The command carries an
opaque record ID and the absolute database path because a fresh core need
not replay the original environment overrides. On restart the helper checks
the actual core ID, kept terminal, enrollment label and stored owner. Older
commands that carry only a record ID still use the original environment.

Pi 1.7.0 handles Unix `SIGTERM` through the same disposal path used for
interactive quit. Both paths can emit `session_shutdown` with `reason: "quit"`
and exit with code `0`. If `SIGTERM` reaches only Pi, that wait result is
indistinguishable from intentional quit to the supervisor. Kavex treats it as
an observed exit, so a graceful shutdown handled by Pi may leave the session
unrecovered. [Pi signal handling and exit paths](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L4262-L4306) · [Pi shutdown event](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/coding-agent/src/core/agent-session-runtime.ts#L397-L410)

A future Pi lifecycle contract would need to expose the cause selected by its
shutdown entry point, with a distinct signal reason carrying the signal name.
The extension could then send that cause over a bounded, invocation-bound
channel that the supervisor drains before classifying exit code zero. Signal
delivery alone does not establish the cause because delivery can overlap an
intentional quit.

### Policy and actions

After a compatible core replays an eligible record, **Ask** is the default.
The panel offers **Resume** or **Skip** while the pending attempt is live and
the terminal has the matching enrollment. **Automatic** starts eligible
sessions without asking, and **Manual** keeps the restored terminal
available for manual recovery. Ask and automatic replay use the same exact
recipe and ownership checks. The supervisor verifies the core, terminal,
enrollment, prior owner and generation. The database records each supervisor's
process-lifetime marker alongside its PID. The supervisor holds a local SQLite
file lock while running. A readable matching marker confirms it has released
the lock even if another process occupies that PID. Missing or unreadable
lifetime evidence leaves an occupied PID blocked. An interrupted supervisor can
leave its marker on disk for later status and replay checks.

Pi's replay reservation checks for another live managed owner or unresolved
attempt sharing the same filesystem file identity within the core, including
hard links. Replay keeps the pinned session and profile paths and rechecks the
launcher selected by the original shell and the supported Pi version. If the
launcher is unavailable or has changed, use manual recovery. Windows CMD
launches use the ordinary path when capture arguments would take the full
command past CMD's limit. Native reports sent directly to the core and agents
started directly in a shell fall outside the managed reservation check.

At most two recovery startups hold slots on a machine. An
acknowledged spawn releases its startup slot on exact confirmation, observed
exit or a 30-second attention deadline. At that deadline a live unconfirmed
child keeps its session reservation. A recent interrupted replay can block
another launch.

**Resume** and **Resume all** approve matching waiting terminals in place.
For other validated recipes they open the saved agent beside its old terminal,
replacing the shell a core restored there once the agent runs, or open a new tab in the recorded local space.
If that space is gone the app recreates it with the recorded name and folder. Each explicit launch spends a
revisioned ticket against the local database, checks competing owners again
at spawn, and restores the recorded cwd and profile. The staying shell remains
available after a launch failure. A live launch without recapture holds its
reservation. A lost owner after a possible spawn requires explicit resolution
until the launch reports its exact session. After that report, a lost owner
leaves an ordinary saved session that can be resumed again. A session's own
**Resume** can reopen an ended conversation on the released core. **Resume
all** only reopens sessions an interruption left in a tab that is still open.
Core terminal addresses are never reused, so a session whose tab was closed,
or whose agent exited cleanly, stays closed unless its own **Resume** is
chosen. A resumed agent with a compatible capture hook can arm replay
again. Codex can delay its hook until the next user turn, so its already
verified UUID stays armed after a successful pinned spawn.

**Copy resume command** is offered for other eligible agents with a validated exact
command once its owner is gone and the helper finds no unresolved attempt or
conflicting managed owner or reservation. The panel rechecks the row before
copying. The person can run the command after checking that the previous
process is gone.
**Clear stalled attempt** is offered for a resolvable reservation after its
supervisor is gone. The person confirms that the former agent has closed to
release it. Managed replay passes an exact recipe as structured arguments and
leaves shell input untouched. Using the newest session in a folder can select
another agent's conversation.
Synthetic prompts would change the session. Typing a command into a shell or
replacing a pane would risk interfering with the process that owns it.

## Growing the app's core

The launch seam (`src/recovery.rs`) is new app core: it runs on every local
launch with an `argv`, reads `recovery-machines.json`, asks the enrolled
helper, and can rewrite the launch's argv, environment and labels. Answers to
the three questions in the repository's `AGENTS.md`:

1. Does the app itself act on it? Yes. It changes what the app starts.
2. Can only the app see it? Yes. The argv of `space.new`, `tab.new`,
   `pane.split` and `terminal.open` exists only inside the app until the core
   starts the terminal, whichever layout, mod or `kavex do` asked for it.
3. Can mods not do it correctly, even with care? Yes. A mod cannot wrap
   another caller's launch before it starts. Status, policy, the panel and
   every agent-specific rule stay in the `session-recovery` mod and its helper.

This changes documented behavior. The guide said a lost terminal's original
command is never run again. A lost terminal still comes back as a shell at its
address, but with a compatible core and an eligible record its exact agent
session can now resume there.
