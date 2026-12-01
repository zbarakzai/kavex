import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { terminals, theme, window } from "herdr";
import { coreId, enrollment, helper, openSavedTab, resumeRuntime, setEnrollment, terminalOnCore } from "./machine.js";

const MODES = [
  ["ask", "Ask", "Ask before resuming an eligible session."],
  ["auto", "Automatic", "Resume eligible sessions when the terminal is restored."],
  ["workspace-only", "Workspace only", "Restore the workspace for manual recovery."],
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
const CLICK_AGENTS = new Set(["claude", "codex", "antigravity"]);
const SKIPPED = new Set(["stale-record", "owner-live", "duplicate-session", "cwd-unavailable"]);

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
  "owner-live": "The saved session is still running.",
  "stale-record": "The saved session changed. Refresh and try again.",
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

function canClickResume(row) {
  if (!CLICK_AGENTS.has(row.agent) || !row.recordId || row.ownerAlive !== false || row.canResolve || row.needsAttention) return false;
  // A click can refresh an older staged helper. That helper's projection is
  // only a display hint. The updated database authorizes each claim.
  return row.canResume ?? (Boolean(row.manualCommand) && (row.phase === "ended" || row.canCopy === true));
}

function distinctSaved(rows) {
  const saved = new Map();
  for (const row of rows) {
    if (!CLICK_AGENTS.has(row.agent) || !row.recordId) continue;
    const key = row.resumeKey ?? row.recordId;
    if (!saved.has(key) || canClickResume(row)) saved.set(key, row);
  }
  return [...saved.values()];
}

function text(t, value) {
  return div().text_size(12).line_height("16px").text_color(t.muted ?? t.dim).child(value);
}

function card(t) {
  return v_flex().flex_none().px(10).py(9).rounded(9)
    .border_1().border_color(t.card_border ?? t.border).bg(t.card ?? t.background);
}

function button(t, id, label, click, selected = false, disabled = false, primary = false) {
  const accent = primary && !disabled;
  return h_flex().id(id).h(27).px(9).flex_none().items_center().rounded(7)
    .border_1().border_color(accent ? t.accent : (t.card_border ?? t.border))
    .bg(accent ? t.accent : selected ? (t.pill_selected ?? t.selected) : (t.card ?? t.background))
    .text_size(12).text_color(accent ? t.accent_foreground : disabled && !selected ? (t.muted ?? t.dim) : t.foreground)
    .when(accent || selected, el => el.font_medium())
    .when(!disabled, el => el.cursor_pointer().hover(s => accent ? s.opacity(0.88) : s.bg(t.hover_strong ?? t.hover)).on_click(click))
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
    this.detailsOpen = false;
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
    const policy = enabled ? this.status?.policy : null;
    const state = this.loading ? "Checking…" : this.error && !this.entry ? "Unavailable" : enabled ? "On" : "Off";
    return card(t).gap(7)
      .child(h_flex().gap(8).justify_between().items_center()
        .child(h_flex().gap(4).items_center().child(div().text_size(13).font_medium().child("This computer"))
          .child(text(t, `· ${state}`)))
        .when(Boolean(this.id && (this.entry || !this.error)), el => el.child(button(t, enabled ? "recovery-disable" : "recovery-enable",
          enabled ? "Disable for new launches" : "Enable recovery",
          (_e, cx) => this.change(cx, id => setEnrollment(id, !enabled)), false, disabled, !enabled))))
      .child(text(t, "Save supported sessions so you can return after an interruption."))
      .when(Boolean(policy), el => el
        .child(div().text_size(11).font_medium().text_color(t.muted).child("After interruption"))
        .child(h_flex().gap(5).flex_wrap().children(MODES.map(([mode, label]) => button(t, `recovery-policy-${mode}`, label,
          (_e, cx) => this.change(cx, (id, entry) => helper(entry, "policy", id, mode, String(policy.revision))),
          policy.mode === mode, disabled || policy.mode === mode))))
        .child(text(t, MODES.find(([mode]) => mode === policy.mode)[2])));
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
    const row = (kind, agents) => h_flex().gap(8).items_start()
      .child(div().w(92).flex_none().text_size(11).line_height("16px").font_medium().text_color(t.muted).child(kind))
      .child(agents);
    return card(t).gap(5)
      .child(row("Automatic", h_flex().gap(5).flex_wrap().text_size(12).line_height("16px")
        .child(div().font_medium().child("Pi"))
        .child(text(t, "· setup required"))))
      .child(row("Click to resume", div().min_w(0).text_size(12).line_height("16px").child("Claude, Codex, Antigravity")))
      .child(row("Copy command", div().min_w(0).text_size(12).line_height("16px").child("OpenCode")));
  }

  details(t) {
    return v_flex().flex_none().gap(5)
      .child(h_flex().id("recovery-details").gap(6).h(26).px(6).items_center().rounded(7)
        .cursor_pointer().hover(el => el.bg(t.hover)).text_size(12).font_medium()
        .on_click((_e, cx) => { this.detailsOpen = !this.detailsOpen; cx.notify(); })
        .child(svg(`mods/workspace-chrome/icons/chevron-${this.detailsOpen ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.muted))
        .child("Details"))
      .when(this.detailsOpen, el => el.child(card(t).gap(6)
        .when(Boolean(this.status), content => content.child(h_flex().child(button(t, "recovery-check-setup", "Check agent setup",
          (_e, cx) => this.checkSetup(cx), false, this.busy || this.reading))))
        .when(Boolean(this.setup), content => content.children(this.setup.map(([name, result]) => text(t, `${name} · ${result}`))))
        .child(text(t, "Pi 1.7.0 · Interactive TUI. Ask and Automatic require a compatible core. A shutdown signal can prevent replay if Pi exits as if you quit."))
        .child(text(t, "Claude Code 2.1.332+ in the 2.1 series · Interactive with hooks. Windows needs a direct executable."))
        .child(text(t, "Codex 0.172.0 · Use --no-daemon and approve the current Kavex hook in /hooks."))
        .child(text(t, "Antigravity CLI 1.4.4+ in the 1.x series · Enable titles and use the current Kavex title bridge."))
        .child(text(t, "OpenCode 1.19.6 · Private interactive TUI with the Kavex capture plugin."))
        .child(text(t, "Resume opens the saved reference in a new tab. It can point to an earlier session after you switch. DeepSeek Harness uses its ordinary launch."))
        .child(text(t, "Setup uses Node.js 22.13+ with SQLite. Added machines need an installed and verified helper. The usage setup updates the Codex hook and Antigravity bridge."))
        .child(text(t, "Pi, Crush, and Hermes can also report directly to the core, which handles their recovery independently."))));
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
    const command = CLICK_AGENTS.has(row.agent) ? null : manualResume(row, this.entry);
    const hasAttempt = row.attemptId && Number.isSafeInteger(row.revision);
    const waiting = hasAttempt && row.ownerAlive && matchesEnrollment(terminal, row) && phase === "pending";
    const canResume = waiting && keptLiveTerminal(terminal, row);
    const queued = hasAttempt && row.ownerAlive && matchesEnrollment(terminal, row) && phase === "approved" && row.detail === "startup-queued";
    const canResolve = hasAttempt && row.canResolve && !row.ownerAlive;
    const confirming = canResolve && this.confirmResolve?.id === row.attemptId && this.confirmResolve.revision === row.revision;
    const eligibility = row.recordId && !row.manualCommand ? "Captured session unavailable."
      : row.native && row.automatic && phase === "active" ? "Eligible for automatic recovery."
        : row.agent === "pi" && !row.native && row.manualCommand ? "Automatic recovery needs setup." : null;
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
    return card(t).id(`recovery-session-${row.attemptId ?? row.enrollmentId}`).gap(4)
      .child(div().text_size(13).font_medium().child(`${AGENT_NAMES[row.agent] ?? row.agent} · ${row.terminalId} · ${PHASES[phase] ?? phase}`))
      .when(Boolean(eligibility), el => el.child(text(t, eligibility)))
      .when(Boolean(details), el => el.child(text(t, details)))
      .when(Boolean(confirming), el => el.child(text(t, "Check the terminal and close any surviving agent before clearing this attempt.")))
      .when(Boolean(waiting || queued || canResolve || command || click), el => el.child(h_flex().pt(3).gap(6)
        .when(click, actions => actions.child(button(t, `recovery-open-${row.enrollmentId}`, "Resume",
          (_e, cx) => this.resumeSaved([row], false, cx), false, this.busy || this.reading)))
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
    const showSessions = rows.length || (this.status && this.entry?.enabled);
    const saved = distinctSaved(this.status?.invocations ?? []);
    const ready = saved.filter(canClickResume).length;
    return v_flex().id("session-recovery").w_full().p(14).gap(9).text_color(t.foreground)
      .child(h_flex().flex_none().gap(8).justify_between().items_center()
        .child(div().text_size(17).font_semibold().child("Session recovery"))
        .child(button(t, "recovery-refresh", "Refresh", (_e, cx) => this.refresh(cx), false, this.busy || this.reading)))
      .when(Boolean(this.error), el => el.child(text(t, this.error).flex_none().text_color(t.failed_text ?? t.foreground)))
      .when(Boolean(this.notice), el => el.child(text(t, this.notice).flex_none()))
      .child(v_flex().id("recovery-body").gap(8)
        // A scroller needs an explicit viewport in a content-fit window.
        .when(this.detailsOpen || rows.length > 2, el => el.h(312).min_h(0).overflow_y_scrollbar())
        .child(this.controls(t))
        .when(Boolean(showSessions), el => el.child(v_flex().flex_none().gap(5)
          .child(h_flex().gap(6).items_center().justify_between()
            .child(div().text_size(11).font_medium().text_color(t.muted).child("Saved sessions"))
            .when(ready > 0, actions => actions.child(h_flex().gap(6).items_center()
              .child(text(t, `${ready} ready`))
              .child(button(t, "recovery-resume-all", "Resume all", (_e, cx) => this.resumeSaved(saved, true, cx), false, this.busy || this.reading)))))
          .when(!rows.length, list => list.child(text(t, "Open a supported agent through Kavex to save a session.")))
          .children(rows.map(row => this.session(t, row, addresses.get(row.terminalId))))))
        .child(this.agents(t))
        .child(this.details(t)));
  }
}
