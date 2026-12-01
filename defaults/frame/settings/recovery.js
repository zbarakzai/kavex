import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { terminals, theme, window } from "herdr";
import { coreId, enrollment, helper, openSavedTab, resumeRuntime, setEnrollment, terminalOnCore } from "./recovery-machine.js";
import { look, MONO, sectionLabel } from "./look.js";
import { clickAgents, copyPhases, maxManualPacketLength } from "./recovery-shared.js";

const MODES = [
  ["ask", "Ask", "Ask before resuming an eligible session."],
  ["auto", "Automatic", "Resume eligible sessions when the terminal is restored."],
  ["workspace-only", "Manual", "Restore the workspace; resume agents yourself."],
];

const AGENT_NAMES = {
  pi: "Pi", claude: "Claude Code", codex: "Codex", antigravity: "Antigravity",
  opencode: "OpenCode", opencode2: "OpenCode", dsh: "DeepSeek Harness",
};
const SKIPPED = new Set(["stale-record", "owner-live", "duplicate-session", "cwd-unavailable"]);

const PHASES = {
  unknown: "Session unknown",
  active: "Running",
  ending: "Agent closing",
  lost: "Interrupted",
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
  "owner-live": "The saved session is still running.",
  "stale-record": "The saved session changed. Reopen Recovery and try again.",
  "cwd-unavailable": "The saved working folder is unavailable.",
  "ticket-expired": "The new tab did not start in time. Check your workspace and try again.",
  "ticket-unavailable": "This resume request was already used or is no longer available.",
  "wrong-terminal": "Resume needs a new local terminal.",
  "recapture-unavailable": "The saved session was launched, but Kavex could not confirm it. Check its tab.",
  "manual-arguments-unrepresentable": "The agent launcher cannot carry the saved arguments safely.",
  "spawn-failed": "The agent could not be started. The terminal and workspace are still available.",
  "child-exit": "The agent exited with an error. The terminal and workspace are still available.",
  "child-signal": "The agent was interrupted before recovery could be confirmed.",
  "supervisor-signal": "The recovery process was interrupted.",
  "duplicate-session": "This exact session is open or has an unresolved recovery attempt.",
  "profile-changed": "The agent profile changed.",
  "capture-unavailable": "The agent’s current version or launch options do not support managed capture.",
  "program-unavailable": "Kavex could not find this command on this computer.",
  "database-unavailable": "The local recovery database could not be read.",
  "invalid-arguments": "Turn Save sessions off and on to update recovery setup.",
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
    if (data.length >= maxManualPacketLength) return null;
    const runner = [transport.node, transport.runtime, "manual"].map(psQuote).join(" ");
    const name = psQuote(command.argv[0]);
    // PowerShell resolves the file. Node receives the saved words as data and
    // scopes profile variables to the child, including absent overrides.
    return `& { $name = [System.Management.Automation.WildcardPattern]::Escape(${name}); ` +
      `$program = Microsoft.PowerShell.Core\\Get-Command -Name $name -ErrorAction SilentlyContinue; ` +
      `if ($null -eq $program -or $program.CommandType -notin @('Application','ExternalScript')) { throw 'The saved agent must resolve to a program file.' }; ` +
      `$data = ${psQuote(data)}; ` +
      `if ($data.Length + $program.Path.Length -gt ${maxManualPacketLength}) { throw 'The saved resume command is too long.' }; ` +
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
      row.detail === "duplicate-session" || !copyPhases.has(row.phase)) return null;
  return copyCommand(row.manualCommand, window()?.platform === "windows", { ...entry, agent: row.agent });
}

function matchesEnrollment(terminal, row) {
  return terminal?.address === row.terminalId && terminal.labels?.["kavex.recovery-enrollment"] === row.enrollmentId;
}

function keptLiveTerminal(terminal, row) {
  return matchesEnrollment(terminal, row) && terminal.keep === true && terminal.state === "live";
}

function canClickResume(row) {
  if (!clickAgents.has(row.agent) || !row.recordId || row.ownerAlive !== false || row.canResolve || row.needsAttention) return false;
  // A click can refresh an older staged helper. That helper's projection is
  // only a display hint. The updated database authorizes each claim.
  return row.canResume ?? (Boolean(row.manualCommand) && (row.phase === "ended" || row.canCopy === true));
}

// Resume all reopens what an interruption left behind: sessions whose tab is
// still open (the core never reuses a terminal address). A session that exited
// cleanly, or whose tab was closed, stays closed unless its own Resume is chosen.
function resumeAllSessions(rows, addresses) {
  const saved = new Map();
  for (const row of rows) {
    if (row.phase === "ended" || !addresses.has(row.terminalId) || !canClickResume(row)) continue;
    saved.set(row.resumeKey ?? row.recordId, row);
  }
  return [...saved.values()];
}

function text(t, value) {
  return div().text_size(12).line_height("16px").text_color(t.muted ?? t.dim).child(value);
}

function card(t) {
  return v_flex().w_full().flex_none().px(14).py(3).rounded(14)
    .border_1().border_color(t.card_border).bg(t.card);
}

function button(t, id, label, click, selected = false, disabled = false, primary = false) {
  const accent = primary && !disabled;
  return h_flex().id(id).h(30).px(12).flex_none().items_center().rounded(999)
    .border_1().border_color(accent ? t.accent : t.pill_ring)
    .bg(accent ? t.accent : selected ? t.pill_selected : t.pill)
    .text_size(12).text_color(accent ? t.accent_foreground : disabled && !selected ? (t.muted ?? t.dim) : t.foreground)
    .when(accent || selected, el => el.font_medium())
    .when(!disabled, el => el.cursor_pointer().hover(s => accent ? s.opacity(0.88) : s.bg(t.hover_strong ?? t.hover)).on_click(click))
    .child(label);
}

export default class SessionRecovery {
  init(_props, cx) {
    this.loading = true;
    this.busy = false;
    this.status = null;
    this.entry = null;
    this.id = null;
    this.error = null;
    this.notice = null;
    this.confirmResolve = null;
    this.refresh(cx);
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
      this.entry = entry;
      const status = this.entry && await helper(this.entry, "status", this.id);
      if (status && (!status.ok || !Array.isArray(status.invocations) ||
          !MODES.some(([mode]) => mode === status.policy?.mode) || !Number.isSafeInteger(status.policy?.revision))) {
        throw new Error("The helper did not return recovery status.");
      }
      this.status = status;
      this.error = null;
    } catch (error) {
      this.preparedEnrollment = null;
      if (!this.id) this.entry = null;
      this.status = null;
      this.error = error.message ?? String(error);
    } finally {
      this.loading = false;
    }
  }

  change(cx, action, reload = true) {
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
        this.preparedEnrollment = null;
        this.notice = error.message ?? String(error);
      }
      if (reload || this.notice) await this.load(false);
      this.busy = false;
      this.savingEnrollment = null;
      cx.notify();
    });
  }

  saveEnrollment(enabled, cx) {
    if (this.busy || this.reading || !this.id) return;
    this.savingEnrollment = enabled;
    this.change(cx, async id => {
      const saved = await setEnrollment(id, enabled, this.preparedEnrollment);
      if (!saved) return;
      this.entry = saved.entry;
      if (enabled) this.preparedEnrollment = { ...saved.entry };
      // Setup already read the database. A toggle changes enrollment only;
      // it does not require another status process before showing its result.
      if (saved.status) this.status = saved.status;
      this.error = null;
    }, false);
  }

  controls(t) {
    const disabled = this.busy || this.reading || this.loading;
    const enabled = this.savingEnrollment ?? (this.entry?.enabled === true);
    const policy = this.entry?.enabled ? this.status?.policy : null;
    const available = Boolean(this.id && (this.entry || !this.error));
    const toggle = div().id(enabled ? "recovery-disable" : "recovery-enable")
      .relative().w(36).h(20).flex_none().rounded(10)
      .bg(enabled ? t.foreground : t.pill_selected)
      .tooltip(enabled ? "Stop saving new sessions" : "Save new sessions")
      .when(disabled, el => el.opacity(0.5))
      .when(!disabled, el => el.cursor_pointer().on_click((_e, cx) => this.saveEnrollment(!enabled, cx)))
      .child(div().absolute().top(2).left(enabled ? 18 : 2).size(16).rounded(8).bg(enabled ? t.surface : t.muted));
    return card(t)
      .child(h_flex().w_full().min_h(58).py(9).gap(16).items_center()
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().text_size(13.5).child("Save sessions"))
          .child(text(t, "For new agents started in Kavex.")))
        .child(h_flex().gap(8).items_center()
          .when(this.savingEnrollment != null, el => el.child(text(t, "Saving…")))
          .child(available ? toggle : text(t, this.loading ? "Loading…" : "Unavailable"))))
      .when(Boolean(policy), el => el.child(h_flex().w_full().min_h(58).py(9).gap(16).items_center()
        .child(div().flex_1().text_size(13.5).child("After interruption"))
        .child(h_flex().flex_none().p(3).gap(2).rounded(999).border_1().border_color(t.pill_ring).bg(t.pill)
          .children(MODES.map(([mode, label, hint]) => h_flex().id(`recovery-policy-${mode}`)
            .h(26).px(12).items_center().rounded(13).text_size(13).tooltip(hint)
            .bg(policy.mode === mode ? t.pill_selected : t.pill)
            .text_color(policy.mode === mode ? t.foreground : t.muted)
            .when(disabled, choice => choice.opacity(0.5))
            .when(!disabled && policy.mode !== mode, choice => choice.cursor_pointer().hover(s => s.bg(t.hover_strong))
              .on_click((_e, cx) => this.change(cx, (id, entry) => helper(entry, "policy", id, mode, String(policy.revision)))))
            .child(label))))));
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

  resumeSaved(rows, all, cx) {
    this.change(cx, async (id, entry, cx) => {
      const runtime = await resumeRuntime(id, entry, this.status?.resumeVersion);
      let opened = 0;
      let skipped = 0;
      const failed = [];
      let firstSkip;
      for (const row of rows) {
        if (!canClickResume(row)) { skipped++; continue; }
        const name = AGENT_NAMES[row.agent];
        this.notice = `Resuming ${name}…${all ? ` ${opened} opened` : ""}`;
        cx.notify();
        try {
          const claim = await helper(runtime, "resume-claim", id, row.recordId, String(row.revision));
          if (!claim.ok && SKIPPED.has(claim.code)) {
            skipped++;
            firstSkip ??= REASONS[claim.code];
            continue;
          }
          if (!claim.ok) throw new Error(REASONS[claim.code] ?? "Kavex could not reserve the saved session.");
          if (!/^[a-f0-9]{64}$/.test(claim.ticket ?? "")) throw new Error("The recovery helper did not return a valid resume request.");
          openSavedTab(runtime, claim.ticket, name, all && opened > 0);
          const deadline = Date.now() + 25_000;
          for (;;) {
            const result = await helper(runtime, "resume-result", claim.ticket);
            if (result.state === "opened") { opened++; break; }
            if (!result.ok || result.state === "failed") {
              throw new Error(REASONS[result.detail ?? result.code] ?? "Check the new tab for the launch error.");
            }
            if (Date.now() >= deadline) throw new Error("The new tab did not confirm startup. Check the tab before trying again.");
            await cx.sleep(500);
          }
        } catch (error) {
          failed.push(`${name}: ${error.message ?? String(error)}`);
        }
      }
      const counts = `${opened} opened · ${skipped} skipped · ${failed.length} failed`;
      this.notice = all ? [counts, failed[0]].filter(Boolean).join(". ")
        : failed[0] ?? firstSkip ?? (opened ? "Opened the saved session in a new tab." : "This saved session is unavailable.");
    });
  }

  session(t, row, terminal) {
    const phase = phaseOf(row);
    const click = canClickResume(row);
    const command = clickAgents.has(row.agent) ? null : manualResume(row, this.entry);
    const hasAttempt = row.attemptId && Number.isSafeInteger(row.revision);
    const waiting = hasAttempt && row.ownerAlive && matchesEnrollment(terminal, row) && phase === "pending";
    const canResume = waiting && keptLiveTerminal(terminal, row);
    const queued = hasAttempt && row.ownerAlive && matchesEnrollment(terminal, row) && phase === "approved" && row.detail === "startup-queued";
    const canResolve = hasAttempt && row.canResolve && !row.ownerAlive;
    const confirming = canResolve && this.confirmResolve?.id === row.attemptId && this.confirmResolve.revision === row.revision;
    const eligibility = !click && !row.ownerAlive && phase !== "unconfirmed" && row.recordId && !row.manualCommand ? "Saved session unavailable."
      : row.agent === "pi" && !row.native && row.manualCommand ? "Automatic recovery needs setup." : null;
    const details = phase === "unconfirmed" ? "Check this tab for sign-in, trust or startup prompts."
      : phase === "pending" && !row.ownerAlive ? "The process waiting to resume is gone."
        : REASONS[row.detail] ?? row.detail;
    const decide = (action, cx) => this.change(cx, async (_id, entry) => {
      // The public core read and the revisioned helper decision are separate operations.
      if (action === "resume" && !keptLiveTerminal(await terminalOnCore(row.terminalId), row)) {
        throw new Error("The terminal changed. Resume is available only in its kept, live terminal.");
      }
      return helper(entry, "decide", row.attemptId, String(row.revision), action);
    });
    return v_flex().id(`recovery-session-${row.attemptId ?? row.enrollmentId}`).w_full().py(12).gap(5)
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(13.5).font_medium().child(AGENT_NAMES[row.agent] ?? row.agent))
        .child(div().font_family(MONO).text_size(11).text_color(t.label).child(row.terminalId))
        .child(div().flex_1())
        .child(text(t, PHASES[phase] ?? phase)))
      .when(Boolean(eligibility), el => el.child(text(t, eligibility)))
      .when(Boolean(details), el => el.child(text(t, details)))
      .when(Boolean(confirming), el => el.child(text(t, "Check the terminal and close any surviving agent before clearing this attempt.")))
      .when(Boolean(waiting || queued || canResolve || command || click), el => el.child(h_flex().pt(3).gap(6).flex_wrap()
        .when(click, actions => actions.child(button(t, `recovery-open-${row.enrollmentId}`, "Resume",
          (_e, cx) => this.resumeSaved([row], false, cx), false, this.busy || this.reading)))
        .when(Boolean(canResume), actions => actions.child(button(t, `recovery-resume-${row.attemptId}`,
          "Resume", (_e, cx) => decide("resume", cx), false, this.busy || this.reading)))
        .when(Boolean(waiting || queued), actions => actions.child(button(t, `recovery-skip-${row.attemptId}`,
          "Skip", (_e, cx) => decide("skip", cx), false, this.busy || this.reading)))
        .when(Boolean(canResolve), actions => actions.child(button(t,
          `recovery-${confirming ? "confirm-clear" : "clear"}-${row.attemptId}`,
          confirming ? "Agent is closed — clear" : "Clear attempt", (_e, cx) => {
            if (confirming) {
              this.confirmResolve = null;
              decide("resolve", cx);
            } else {
              this.confirmResolve = { id: row.attemptId, revision: row.revision };
              cx.notify();
            }
          }, false, this.busy || this.reading)))
        .when(Boolean(command), actions => actions.child(button(t, `recovery-copy-${row.enrollmentId}`,
          "Copy command", (_e, cx) => this.copyResume(row, cx), false, this.busy || this.reading)))));
  }

  render() {
    const t = look(theme());
    const addresses = new Map(terminals().map(terminal => [terminal.address, terminal]));
    const rows = [...(this.status?.invocations ?? []), ...(this.status?.unresolvedAttempts ?? [])];
    const showSessions = rows.length || (this.status && this.entry?.enabled);
    const interrupted = resumeAllSessions(this.status?.invocations ?? [], addresses);
    const ready = interrupted.length;
    return v_flex().id("session-recovery").w_full().pb(14).gap(10).text_color(t.foreground)
      .child(div().px(2).child(sectionLabel(t, "SESSION RECOVERY")))
      .when(Boolean(this.error), el => el.child(text(t, this.error).flex_none().text_color(t.failed_text ?? t.foreground)))
      .when(Boolean(this.notice), el => el.child(text(t, this.notice).flex_none()))
      .child(v_flex().id("recovery-body").gap(22)
        .child(this.controls(t))
        .when(Boolean(showSessions), el => el.child(v_flex().flex_none().gap(5)
          .child(h_flex().px(2).pb(5).gap(6).items_center().justify_between()
            .child(sectionLabel(t, "SAVED SESSIONS"))
            .when(ready > 0, actions => actions.child(h_flex().gap(6).items_center()
              .child(text(t, `${ready} ready`))
              .child(button(t, "recovery-resume-all", "Resume all", (_e, cx) => this.resumeSaved(interrupted, true, cx), false, this.busy || this.reading)))))
          .child(card(t)
            .when(!rows.length, list => list.child(text(t, "New sessions will appear here.").py(16)))
            .children(rows.map((row, index) => this.session(t, row, addresses.get(row.terminalId))
              .when(index > 0, item => item.border_t_1().border_color(t.card_border)))))))
      );
  }
}
