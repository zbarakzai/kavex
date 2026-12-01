import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { terminals, theme, window } from "herdr";
import { coreId, enrollment, helper, setEnrollment, terminalOnCore } from "./machine.js";

const MODES = [
  ["auto", "Automatic", "Resume eligible sessions after a terminal is restored."],
  ["ask", "Ask", "Wait for your decision before resuming an eligible session."],
  ["workspace-only", "Workspace only", "Restore the workspace and leave Kavex-managed sessions for manual recovery."],
];

const SETUP_CHECKS = [
  ["Pi", "pi"],
  ["Claude Code", "claude"],
  ["Codex", "codex", "--no-daemon"],
  ["Antigravity CLI", "agy"],
  ["OpenCode", "opencode"],
];

const AGENT_NAMES = {
  pi: "Pi", claude: "Claude Code", codex: "Codex", antigravity: "Antigravity CLI",
  opencode: "OpenCode", opencode2: "OpenCode", dsh: "DeepSeek Harness",
};

const PHASES = {
  unknown: "Session unknown",
  active: "Agent running",
  ending: "Agent closing",
  lost: "Agent lost",
  pending: "Waiting for your decision",
  approved: "Launching",
  "awaiting-capture": "Launching",
  unconfirmed: "Unconfirmed",
  failed: "Resume failed",
  blocked: "Resume blocked",
  skipped: "Resume skipped",
  "workspace-only": "Workspace restored",
  ended: "Agent ended",
  abandoned: "Attempt dismissed",
  resolved: "Attempt cleared",
};

const REASONS = {
  "startup-queued": "Waiting for another recovery to finish starting.",
  "owner-gone": "The process waiting to resume is gone.",
  "spawn-failed": "The agent could not be started. The terminal and workspace are still available.",
  "child-exit": "The agent exited with an error. The terminal and workspace are still available.",
  "child-signal": "The agent was interrupted before recovery could be confirmed.",
  "supervisor-signal": "The recovery process was interrupted.",
  "duplicate-session": "This exact session is open or has an unresolved recovery attempt.",
  "profile-changed": "The agent profile changed.",
  "capture-unavailable": "The agent’s current version or launch options do not support managed capture.",
  "program-unavailable": "Kavex could not find this command on this computer.",
  "database-unavailable": "The local recovery database could not be read.",
  "invalid-arguments": "Enable recovery again to install the current helper.",
  "session-file-unavailable": "The captured session file is unavailable.",
  "crash-cutoff": "A recent recovery was interrupted.",
  "policy-changed": "The recovery policy changed while this attempt was waiting.",
  "stale-policy": "The recovery policy changed. Review the current setting and choose again.",
  "stale-decision": "This attempt changed. Review its current status.",
  "manually-resolved": "You confirmed that the previous agent was closed.",
  declined: "You skipped this attempt.",
};

const quote = (word) => `'${word.replace(/'/g, "'\\''")}'`;
const psQuote = (word) => `'${word.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
const MAX_MANUAL_PACKET = 16_384;

export function copyCommand(command, windows, transport) {
  if (!command || typeof command.cwd !== "string" || !Array.isArray(command.argv) || !command.argv.length ||
      !command.argv.every(word => typeof word === "string") || !command.env || typeof command.env !== "object" ||
      !Array.isArray(command.unsetEnv)) return null;
  const vars = Object.entries(command.env);
  const envName = (key) => typeof key === "string" && /^[A-Z_][A-Z0-9_]*$/.test(key);
  if (!vars.every(([key, value]) => envName(key) && typeof value === "string") ||
      !command.unsetEnv.every(key => envName(key) && !Object.hasOwn(command.env, key))) return null;
  if (windows) {
    if (![transport?.node, transport?.runtime, transport?.agent].every(value => typeof value === "string" && value)) return null;
    const data = encodeURIComponent(JSON.stringify({
      agent: transport.agent, argv: command.argv, cwd: command.cwd, env: command.env, unsetEnv: command.unsetEnv,
    }));
    if (data.length >= MAX_MANUAL_PACKET) return null;
    const runner = [transport.node, transport.runtime, "manual"].map(psQuote).join(" ");
    const name = psQuote(command.argv[0]);
    // PowerShell resolves the file. Node receives the saved words as data and
    // scopes profile variables to the child, including absent overrides.
    return `& { $name = [System.Management.Automation.WildcardPattern]::Escape(${name}); ` +
      `$program = Microsoft.PowerShell.Core\\Get-Command -Name $name -ErrorAction SilentlyContinue; ` +
      `if ($null -eq $program -or $program.CommandType -notin @('Application','ExternalScript')) { throw 'The saved agent must resolve to a program file.' }; ` +
      `$data = ${psQuote(data)}; ` +
      `if ($data.Length + $program.Path.Length -gt ${MAX_MANUAL_PACKET}) { throw 'The saved resume command is too long.' }; ` +
      `& ${runner} $data $program.Path }`;
  }
  const unset = command.unsetEnv.flatMap(key => ["-u", key]);
  const words = ["env", ...unset, ...vars.map(([key, value]) => `${key}=${quote(value)}`), ...command.argv.map(quote)];
  return `(cd ${quote(command.cwd)} && ${words.join(" ")})`;
}

function phaseOf(row) {
  if ((row.phase === "awaiting-capture" || row.phase === "approved") && row.needsAttention) return "unconfirmed";
  if (row.phase === "active" && !row.ownerAlive) return "lost";
  return row.phase;
}

function manualResume(row, entry) {
  if (!row?.recordId || row.canCopy !== true || row.ownerAlive !== false || row.canResolve || row.needsAttention ||
      row.detail === "duplicate-session" ||
      !["lost", "failed", "skipped", "workspace-only", "abandoned", "blocked", "resolved"].includes(phaseOf(row))) return null;
  return copyCommand(row.manualCommand, window()?.platform === "windows", { ...entry, agent: row.agent });
}

function matchesEnrollment(terminal, row) {
  return terminal?.address === row.terminalId && terminal.labels?.["kavex.recovery-enrollment"] === row.enrollmentId;
}

function keptLiveTerminal(terminal, row) {
  return matchesEnrollment(terminal, row) && terminal.keep === true && terminal.state === "live";
}

function text(t, value) {
  return div().text_size(12).line_height("17px").text_color(t.label ?? t.dim).child(value);
}

function button(t, id, label, click, selected = false, disabled = false) {
  return h_flex().id(id).h(30).px(11).flex_none().items_center().rounded(999)
    .border_1().border_color(t.pill_ring ?? t.border)
    .bg(selected ? (t.pill_selected ?? t.selected) : (t.pill ?? t.background))
    .text_size(12).text_color(disabled ? (t.label ?? t.dim) : t.foreground)
    .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover_strong ?? t.hover)).on_click(click))
    .child(label);
}

export default class SessionRecovery extends View {
  init(_props, cx) {
    this.loading = true;
    this.busy = false;
    this.status = null;
    this.entry = null;
    this.id = null;
    this.error = null;
    this.notice = null;
    this.confirmResolve = null;
    this.setup = null;
    this.refresh(cx);
    cx.timer.every(2500, cx => {
      if (this.entry && !this.busy) this.refresh(cx, false);
    });
  }

  refresh(cx, identify = true) {
    if (this.reading || this.busy) return;
    this.reading = true;
    cx.notify();
    cx.spawn(async cx => {
      await this.load(identify);
      this.reading = false;
      cx.notify();
    });
  }

  async load(identify) {
    try {
      // Mounted refreshes read the helper only. On Unix, a standalone hc
      // status command can start an absent core.
      if (identify) {
        this.id = null;
        this.id = await coreId();
      }
      const entry = await enrollment(this.id);
      if (entry?.runtime !== this.entry?.runtime) this.setup = null;
      this.entry = entry;
      const status = this.entry && await helper(this.entry, "status", this.id);
      if (status && (!status.ok || !Array.isArray(status.invocations) ||
          !MODES.some(([mode]) => mode === status.policy?.mode) || !Number.isSafeInteger(status.policy?.revision))) {
        throw new Error("The helper did not return recovery status.");
      }
      this.status = status;
      this.error = null;
    } catch (error) {
      if (!this.id) this.entry = null;
      this.status = null;
      this.error = error.message ?? String(error);
    } finally {
      this.loading = false;
    }
  }

  change(cx, action) {
    if (this.busy || this.reading || !this.id) return;
    this.busy = true;
    const id = this.id;
    const runtime = this.entry;
    this.notice = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const connected = await coreId();
        if (connected !== id) {
          this.id = connected;
          throw new Error("The local core changed. Review recovery status again.");
        }
        const current = await enrollment(id);
        if (runtime?.node !== current?.node || runtime?.runtime !== current?.runtime ||
            runtime?.db !== current?.db || runtime?.enabled !== current?.enabled) {
          throw new Error("Recovery enrollment changed. Review the current setting and choose again.");
        }
        const reply = await action(id, current, cx);
        if (reply?.ok === false) throw new Error(REASONS[reply.code] ?? `The helper declined the request (${reply.code}).`);
      } catch (error) {
        this.notice = error.message ?? String(error);
      }
      await this.load(false);
      this.busy = false;
      cx.notify();
    });
  }

  controls(t) {
    const disabled = this.busy || this.reading;
    const enabled = this.entry?.enabled === true;
    const policy = this.status?.policy;
    return v_flex().gap(9).p(12).rounded(12).border_1().border_color(t.card_border ?? t.border).bg(t.card ?? t.background)
      .child(h_flex().gap(10).justify_between().items_center()
        .child(div().text_size(13).font_medium().child("This computer"))
        .when(Boolean(this.id && (this.entry || !this.error)), el => el.child(button(t, enabled ? "recovery-disable" : "recovery-enable",
          enabled ? "Disable for new launches" : "Enable managed recovery",
          (_e, cx) => this.change(cx, id => setEnrollment(id, !enabled)), false, disabled))))
      .child(text(t, enabled
        ? "Kavex saves exact sessions for supported launches on this computer."
        : "Save exact sessions for supported agent launches on this computer."))
      .when(Boolean(policy), el => el
        .child(h_flex().gap(5).children(MODES.map(([mode, label]) => button(t, `recovery-policy-${mode}`, label,
          (_e, cx) => this.change(cx, (id, entry) => helper(entry, "policy", id, mode, String(policy.revision))),
          policy.mode === mode, disabled || policy.mode === mode))))
        .child(text(t, MODES.find(([mode]) => mode === policy.mode)[2]))
        .child(text(t, "These choices apply to Kavex-managed sessions. Pi, Crush, and Hermes can also report directly to the core, which handles their recovery independently.")));
  }

  checkSetup(cx) {
    this.change(cx, async (id, entry) => {
      this.setup = await Promise.all(SETUP_CHECKS.map(async ([name, ...argv]) => {
        try {
          const reply = await helper(entry, "probe", id, "--", ...argv);
          if (reply.ok) return [name, "Ready for a supported launch."];
          const reason = typeof reply.reason === "string" && reply.reason.length <= 400 && !/[\x00-\x1f]/.test(reply.reason) ? reply.reason : null;
          return [name, reason ?? REASONS[reply.code] ?? "Kavex could not verify this launch."];
        } catch {
          return [name, "Kavex could not check this launch."];
        }
      }));
    });
  }

  agents(t) {
    return v_flex().gap(6).p(12).rounded(12).border_1().border_color(t.card_border ?? t.border).bg(t.card ?? t.background)
      .child(h_flex().gap(10).justify_between().items_center()
        .child(div().text_size(13).font_medium().child("Supported agents"))
        .when(Boolean(this.status), el => el.child(button(t, "recovery-check-setup", "Check agent setup",
          (_e, cx) => this.checkSetup(cx), false, this.busy || this.reading))))
      .child(text(t, "Pi 1.7.0 supports Automatic and Ask with a compatible core. It also supports manual resume."))
      .child(text(t, "Pi can exit normally after handling a shutdown signal. Kavex may treat that exit as a quit and skip automatic recovery."))
      .child(text(t, "Manual resume is available for supported launches of Claude Code 2.1 (2.1.332+), Antigravity CLI 1.x (1.4.4+), Codex 0.172.0 with --no-daemon, and the private OpenCode 1.19.6 TUI."))
      .child(text(t, "The session saved for manual resume can be an earlier session after you switch sessions."))
      .child(text(t, "Codex needs the current Kavex hook and approval in /hooks. Antigravity needs title reporting and the current Kavex bridge. The existing usage setup installs or updates these scripts."))
      .child(text(t, "DeepSeek Harness capture is unavailable for the current launchers."))
      .when(Boolean(this.setup), el => el
        .child(text(t, "Checked the commands and profiles visible to Kavex."))
        .children(this.setup.map(([name, result]) => text(t, `${name} · ${result}`))));
  }

  copyResume(row, cx) {
    this.change(cx, async (id, entry, cx) => {
      const status = await helper(entry, "status", id, row.terminalId, row.enrollmentId);
      const latest = status.invocations?.find(candidate => candidate.terminalId === row.terminalId &&
        candidate.enrollmentId === row.enrollmentId && candidate.recordId === row.recordId &&
        candidate.attemptId === row.attemptId && candidate.revision === row.revision);
      const command = manualResume(latest, entry);
      if (!command) throw new Error("This saved session is no longer available to copy. Review its current status.");
      cx.write_to_clipboard(command);
      const shell = window()?.platform === "windows" ? "PowerShell" : "POSIX shell";
      this.notice = `Copied a ${shell} command. Check that the session is closed before you run it.`;
    });
  }

  session(t, row, terminal) {
    const phase = phaseOf(row);
    const command = manualResume(row, this.entry);
    const hasAttempt = row.attemptId && Number.isSafeInteger(row.revision);
    const waiting = hasAttempt && row.ownerAlive && matchesEnrollment(terminal, row) && phase === "pending";
    const canResume = waiting && keptLiveTerminal(terminal, row);
    const queued = hasAttempt && row.ownerAlive && matchesEnrollment(terminal, row) && phase === "approved" && row.detail === "startup-queued";
    const canResolve = hasAttempt && row.canResolve && !row.ownerAlive;
    const confirming = canResolve && this.confirmResolve?.id === row.attemptId && this.confirmResolve.revision === row.revision;
    const capture = row.manualCommand ? "Exact session captured"
      : row.recordId ? "Captured session unavailable" : "Exact session unavailable";
    const manualOnly = Object.hasOwn(AGENT_NAMES, row.agent) && row.agent !== "pi";
    let eligibility = "Automatic recovery requires a compatible core.";
    if (manualOnly) {
      eligibility = command ? "You can resume this saved session manually." : "Automatic recovery is unavailable for this agent.";
    } else if (row.native) {
      if (row.automatic && phase === "active") eligibility = "Eligible for automatic recovery. Your Recovery policy controls how it resumes.";
      else if (phase === "pending" && row.ownerAlive) eligibility = "Ready to resume when you decide.";
      else if (command) eligibility = "You can resume this saved session manually.";
      else if (row.manualCommand && phase === "active") eligibility = "This session is still open.";
      else eligibility = "This terminal uses a core that supports automatic recovery.";
    } else if (command) {
      eligibility += " You can resume this saved session manually.";
    }
    const details = phase === "unconfirmed" ? "Recovery has no exact confirmation. Check the terminal for sign-in, trust or startup messages."
      : phase === "pending" && !row.ownerAlive ? "The process waiting to resume is gone."
        : REASONS[row.detail] ?? row.detail;
    const decide = (action, cx) => this.change(cx, async (_id, entry) => {
      // The public core read and the revisioned helper decision are separate operations.
      if (action === "resume" && !keptLiveTerminal(await terminalOnCore(row.terminalId), row)) {
        throw new Error("The terminal changed. Resume is available only in its kept, live terminal.");
      }
      return helper(entry, "decide", row.attemptId, String(row.revision), action);
    });
    return v_flex().id(`recovery-session-${row.attemptId ?? row.enrollmentId}`).gap(5).p(10).rounded(10)
      .border_1().border_color(t.card_border ?? t.border).bg(t.card ?? t.background)
      .child(div().text_size(13).font_medium().child(`${AGENT_NAMES[row.agent] ?? row.agent} · ${row.terminalId} · ${PHASES[phase] ?? phase}`))
      .child(text(t, `${capture}. ${eligibility}`))
      .when(Boolean(details), el => el.child(text(t, details)))
      .when(Boolean(confirming), el => el.child(text(t, "Check the terminal and close any surviving agent before clearing this attempt.")))
      .when(Boolean(waiting || queued || canResolve || command), el => el.child(h_flex().pt(3).gap(6)
        .when(Boolean(canResume), actions => actions.child(button(t, `recovery-resume-${row.attemptId}`,
          "Resume", (_e, cx) => decide("resume", cx), false, this.busy || this.reading)))
        .when(Boolean(waiting || queued), actions => actions.child(button(t, `recovery-skip-${row.attemptId}`,
          "Skip", (_e, cx) => decide("skip", cx), false, this.busy || this.reading)))
        .when(Boolean(canResolve), actions => actions.child(button(t,
          `recovery-${confirming ? "confirm-clear" : "clear"}-${row.attemptId}`,
          confirming ? "I checked the agent is closed" : "Clear stalled attempt", (_e, cx) => {
            if (confirming) {
              this.confirmResolve = null;
              decide("resolve", cx);
            } else {
              this.confirmResolve = { id: row.attemptId, revision: row.revision };
              cx.notify();
            }
          }, false, this.busy || this.reading)))
        .when(Boolean(command), actions => actions.child(button(t, `recovery-copy-${row.enrollmentId}`,
          "Copy resume command", (_e, cx) => this.copyResume(row, cx), false, this.busy || this.reading)))));
  }

  render() {
    const t = theme();
    const addresses = new Map(terminals().map(terminal => [terminal.address, terminal]));
    const rows = [...(this.status?.invocations ?? []), ...(this.status?.unresolvedAttempts ?? [])];
    return v_flex().id("session-recovery").size_full().min_h(0).p(14).gap(12)
      .bg(t.panel ?? t.surface).text_color(t.foreground)
      .child(h_flex().gap(10).justify_between().items_center()
        .child(div().text_size(16).font_medium().child("Session recovery"))
        .child(button(t, "recovery-refresh", "Refresh", (_e, cx) => this.refresh(cx), false, this.busy || this.reading)))
      .child(v_flex().id("recovery-body").flex_1().min_h(0).overflow_y_scrollbar().gap(8)
        .child(this.controls(t))
        .child(text(t, "Added machines need a recovery helper installed and verified on that machine. Setup is available for this computer."))
        .when(Boolean(this.loading || this.error || this.notice), el => el.child(text(t, this.notice ?? this.error ?? "Reading recovery status…")))
        .when(Boolean(this.status && !rows.length), el => el.child(text(t, "No managed sessions yet.")))
        .children(rows.map(row => this.session(t, row, addresses.get(row.terminalId))))
        .child(this.agents(t)));
  }
}
