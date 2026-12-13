import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, panes, props, run, terminals, theme, window } from "herdr";
import { closeRestoredShell, coreId, enrollment, helper, openSavedTab, resumeRuntime, setEnrollment, terminalOnCore } from "./recovery-machine.js";
import { agentLogo, look, MONO, sectionLabel, spinner } from "./look.js";
import { button, card, note, row, section, segmented, toggle } from "./parts.js";
import { clickAgents, copyPhases, maxManualPacketLength } from "./recovery-shared.js";

const MODES = [
  ["ask", "Ask", "Ask before resuming an eligible session."],
  ["auto", "Automatic", "Resume eligible sessions when the terminal is restored."],
  ["workspace-only", "Manual", "Restore the workspace; resume agents yourself."],
];

// These are the saved launchers, even when a shell now occupies the pane.
const AGENT_NAMES = {
  pi: "Pi", claude: "Claude Code", codex: "Codex", antigravity: "Antigravity",
  opencode: "OpenCode", opencode2: "OpenCode", dsh: "DeepSeek Harness",
  cursor: "Cursor", copilot: "Copilot", amp: "Amp", grok: "Grok", kimi: "Kimi",
  kiro: "Kiro", hermes: "Hermes", qoder: "Qoder", crush: "Crush", gemini: "Gemini",
  mastracode: "Mastra Code", muse: "Muse", "prime-agent": "Prime", "command-code": "Command Code",
};
function logo(agent) {
  if (!AGENT_NAMES[agent] || agent === "dsh") return null;
  const name = agent === "opencode2" ? "opencode" : agent;
  return { icon: `icons/${name}.svg`, tint: !["claude", "codex", "antigravity", "amp"].includes(name) };
}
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
  closed: "Tab closed",
  resumed: "Resumed",
  blocked: "Resume blocked",
  skipped: "Resume skipped",
  "workspace-only": "Workspace restored",
  ended: "Agent ended",
  abandoned: "Attempt dismissed",
  resolved: "Attempt cleared",
};

const REASONS = {
  "invalid-locator": "Paste the exact session ID or absolute session file path from this agent.",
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
  "session-not-saved": "Copilot has not saved any conversation for this session.",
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

// `open`: its terminal still exists. `running`: the resume keys of sessions open now.
function phaseOf(row, open, running) {
  if ((row.phase === "awaiting-capture" || row.phase === "approved") && row.needsAttention) return "unconfirmed";
  if (!row.ownerAlive && running.has(row.resumeKey)) return "resumed";
  if (!row.ownerAlive && row.detail === "child-signal" && !open) return "closed";
  if (["starting", "approved", "pending"].includes(row.phase) && !row.ownerAlive && row.canResume) return "lost";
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

function waitingForResume(row, terminal) {
  return row.phase === "pending" && row.ownerAlive && row.attemptId && Number.isSafeInteger(row.revision)
    && keptLiveTerminal(terminal, row);
}

function canClickResume(row) {
  if (!row.recordId || row.ownerAlive !== false || row.canResolve || row.needsAttention) return false;
  // A click can refresh an older staged helper. That helper's projection is
  // only a display hint. The updated database authorizes each claim.
  return row.canResume ?? (clickAgents.has(row.agent) && Boolean(row.manualCommand) && (row.phase === "ended" || row.canCopy === true));
}

// Resume all reopens what an interruption left behind: sessions whose tab is
// still open (the core never reuses a terminal address). A session that exited
// cleanly, or whose tab was closed, stays closed unless its own Resume is chosen.
function resumeAllSessions(rows, addresses) {
  const saved = new Map();
  for (const row of rows) {
    if (waitingForResume(row, addresses.get(row.terminalId))) {
      saved.set(row.attemptId, row);
      continue;
    }
    if (row.phase === "ended" || !addresses.has(row.terminalId) || !canClickResume(row)) continue;
    saved.set(row.resumeKey ?? row.recordId, row);
  }
  return [...saved.values()];
}

function text(t, value) {
  return div().text_size(12).line_height("17px").text_color(t.muted).child(value);
}

// The phase's word: amber for an interruption (it needs you), red for a failed resume.
function phaseColor(t, phase) {
  return phase === "lost" ? t.status.blocked.fg : phase === "failed" ? t.failed : t.text_secondary;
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
    const save = toggle(t, enabled ? "recovery-disable" : "recovery-enable", enabled, (_e, cx) => this.saveEnrollment(!enabled, cx),
      { disabled, tooltip: enabled ? "Stop saving new sessions" : "Save new sessions" });
    const modes = MODES.map(([id, label, tooltip]) => ({ id, label, tooltip }));
    return card(t,
      row(t, "Save sessions", "For new agents started in Kavex.", h_flex().gap(8).items_center()
        .when(this.savingEnrollment != null, el => el.child(text(t, "Saving…")))
        .child(available ? save : text(t, this.loading ? "Loading…" : "Unavailable"))),
      policy && row(t, "After interruption", null, segmented(t, "recovery-policy", modes, policy.mode,
        (mode, _e, cx) => this.change(cx, (id, entry) => helper(entry, "policy", id, mode, String(policy.revision))), { disabled })));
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
      const runtime = rows.some(canClickResume) ? await resumeRuntime(id, entry, this.status?.resumeVersion) : entry;
      let firstTerminal;
      let opened = 0;
      let skipped = 0;
      const failed = [];
      let firstSkip;
      let inPlace = false;
      for (const row of rows) {
        if (!canClickResume(row) && row.phase !== "pending") { skipped++; continue; }
        const name = AGENT_NAMES[row.agent] ?? row.agent;
        this.notice = `Resuming ${name}…${all ? ` ${opened} opened` : ""}`;
        cx.notify();
        try {
          if (row.phase === "pending" && row.ownerAlive) {
            if (!waitingForResume(row, await terminalOnCore(row.terminalId))) {
              throw new Error("The terminal changed. Resume is available only in its kept, live terminal.");
            }
            const decision = await helper(runtime, "decide", row.attemptId, String(row.revision), "resume");
            if (!decision.ok) throw new Error(REASONS[decision.code] ?? "Kavex could not resume this terminal.");
            firstTerminal ??= row.terminalId;
            inPlace = true;
            opened++;
            continue;
          }
          const claim = await helper(runtime, "resume-claim", id, row.recordId, String(row.revision));
          if (!claim.ok && SKIPPED.has(claim.code)) {
            skipped++;
            firstSkip ??= REASONS[claim.code];
            continue;
          }
          if (!claim.ok) throw new Error(REASONS[claim.code] ?? "Kavex could not reserve the saved session.");
          if (!/^[a-f0-9]{64}$/.test(claim.ticket ?? "")) throw new Error("The recovery helper did not return a valid resume request.");
          const pane = openSavedTab(runtime, claim.ticket, name, all && opened > 0, row);
          inPlace ||= Boolean(pane);
          const deadline = Date.now() + 25_000;
          for (;;) {
            const result = await helper(runtime, "resume-result", claim.ticket);
            if (result.state === "opened") {
              if (pane && row.phase !== "ended") closeRestoredShell(pane);
              firstTerminal ??= result.terminalId;
              opened++;
              break;
            }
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
      const target = firstTerminal && panes().find(pane => pane.terminal === firstTerminal);
      if (target) {
        run("pane.focus", { pane: target.pane });
        if (!failed.length && !skipped) closeOverlay(props()?.overlay);
      }
      const counts = `${opened} opened · ${skipped} skipped · ${failed.length} failed`;
      this.notice = all ? [counts, failed[0]].filter(Boolean).join(". ")
        : failed[0] ?? firstSkip ?? (!opened ? "This saved session is unavailable."
          : inPlace ? "Resumed the saved session in its tab." : "Opened the saved session in a new tab.");
    });
  }

  session(t, row, terminal, running) {
    const phase = phaseOf(row, Boolean(terminal), running);
    const place = terminal?.labels?.where || row.location?.where || row.manualCommand?.cwd;
    const click = canClickResume(row);
    const select = row.selectionKind && !row.recordId;
    const file = row.selectionKind === "file";
    const command = clickAgents.has(row.agent) ? null : manualResume(row, this.entry);
    const hasAttempt = row.attemptId && Number.isSafeInteger(row.revision);
    const waiting = hasAttempt && row.ownerAlive && matchesEnrollment(terminal, row) && phase === "pending";
    const canResume = waitingForResume(row, terminal);
    const queued = hasAttempt && row.ownerAlive && matchesEnrollment(terminal, row) && phase === "approved" && row.detail === "startup-queued";
    const canResolve = hasAttempt && row.canResolve && !row.ownerAlive;
    const confirming = canResolve && this.confirmResolve?.id === row.attemptId && this.confirmResolve.revision === row.revision;
    const eligibility = row.detail === "session-not-saved" ? null : select ? "Copy the " + (file ? "session file path" : "session ID") + " from this agent to enable Resume."
      : phase === "unknown" && row.ownerAlive ? "Waiting for the agent to report its session."
      : !click && !row.ownerAlive && phase !== "unconfirmed" && row.recordId && !row.manualCommand ? "Saved session unavailable."
      : row.agent === "pi" && !row.native && row.manualCommand ? "Automatic recovery needs setup." : null;
    const details = phase === "unconfirmed" && !row.ownerAlive ? null : phase === "unconfirmed" ? "Check this tab for sign-in, trust or startup prompts."
      : phase === "pending" && !row.ownerAlive ? "The process waiting to resume is gone."
        : phase === "closed" ? "The agent stopped when its tab was closed."
          : phase === "resumed" ? "This session is open in another terminal."
            : REASONS[row.detail] ?? row.detail;
    const decide = (action, cx) => this.change(cx, (_id, entry) =>
      helper(entry, "decide", row.attemptId, String(row.revision), action));
    const off = this.busy || this.reading;
    const act = (id, label, kind, onClick) => button(t, id, label, kind, { small: true, disabled: off, onClick });
    return h_flex().id(`recovery-session-${row.attemptId ?? row.enrollmentId}`).w_full().px(12).py(11).gap(12).items_center()
      .child(agentLogo(logo(row.agent), 22, t))
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_none().text_size(13.5).child(AGENT_NAMES[row.agent] ?? row.agent))
          .child(div().flex_none().font_family(MONO).text_size(11).text_color(t.muted).child(row.terminalId))
          .child(div().min_w(0).truncate().text_size(12).text_color(phaseColor(t, phase)).child(PHASES[phase] ?? phase)))
        .when(Boolean(place), el => el.child(text(t, place).truncate()))
        .when(Boolean(eligibility), el => el.child(text(t, eligibility)))
        .when(Boolean(details), el => el.child(text(t, details)))
        .when(Boolean(confirming), el => el.child(text(t, "Check the terminal and close any surviving agent before clearing this attempt."))))
      .when(Boolean(waiting || queued || canResolve || command || click || select), el => el.child(h_flex().flex_none().gap(8).items_center()
        .when(Boolean(select), actions => actions.child(act(`recovery-select-${row.enrollmentId}`, file ? "Paste path" : "Paste ID", "secondary",
          (_e, cx) => {
            const value = cx.read_from_clipboard()?.trim();
            this.change(cx, (id, entry) => {
              if (!value || value.length > 4096 || /[\x00-\x1f]/.test(value) ||
                  (row.selectionKind === "id" && !/^[a-z0-9][a-z0-9._:-]{0,511}$/i.test(value))) {
                throw new Error(REASONS["invalid-locator"]);
              }
              return helper(entry, "select", id, row.enrollmentId, String(row.revision), value);
            });
          })))
        .when(click, actions => actions.child(act(`recovery-open-${row.enrollmentId}`, "Resume", "primary",
          (_e, cx) => this.resumeSaved([row], false, cx))))
        .when(Boolean(canResume), actions => actions.child(act(`recovery-resume-${row.attemptId}`, "Resume", "primary",
          (_e, cx) => this.resumeSaved([row], false, cx))))
        .when(Boolean(waiting || queued), actions => actions.child(act(`recovery-skip-${row.attemptId}`, "Skip", "secondary",
          (_e, cx) => decide("skip", cx))))
        .when(Boolean(canResolve), actions => actions.child(act(`recovery-${confirming ? "confirm-clear" : "clear"}-${row.attemptId}`,
          confirming ? "Agent is closed — clear" : "Clear attempt", "secondary", (_e, cx) => {
            if (confirming) {
              this.confirmResolve = null;
              decide("resolve", cx);
            } else {
              this.confirmResolve = { id: row.attemptId, revision: row.revision };
              cx.notify();
            }
          })))
        .when(Boolean(command), actions => actions.child(act(`recovery-copy-${row.enrollmentId}`, "Copy command", "ghost",
          (_e, cx) => this.copyResume(row, cx))))));
  }

  // What the last action said: with the spinner while it's still going.
  noticeLine(t) {
    if (!this.notice) return null;
    if (!this.busy) return note(t, this.notice);
    return h_flex().px(4).gap(8).items_center().text_size(13).text_color(t.text_secondary)
      .child(spinner(t, 11, t.foreground))
      .child(div().flex_1().min_w(0).child(this.notice));
  }

  render() {
    const t = look(theme());
    const addresses = new Map(terminals().map(terminal => [terminal.address, terminal]));
    const rows = [...(this.status?.invocations ?? []), ...(this.status?.unresolvedAttempts ?? [])];
    const priority = row => waitingForResume(row, addresses.get(row.terminalId)) || canClickResume(row) ? 0
      : row.canResolve || row.selectionKind ? 1 : 2;
    rows.sort((a, b) => priority(a) - priority(b));
    const showSessions = rows.length || (this.status && this.entry?.enabled);
    const interrupted = resumeAllSessions(this.status?.invocations ?? [], addresses);
    const running = new Set(rows.filter(row => row.ownerAlive && row.resumeKey).map(row => row.resumeKey));
    const ready = interrupted.length;
    const sessions = () => v_flex().w_full().gap(10)
      .child(h_flex().w_full().gap(8).items_center()
        .child(div().px(4).child(sectionLabel(t, "Saved sessions")))
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).when(ready > 0, el => el.child(`${ready} ready`)))
        .when(ready > 0, el => el.child(button(t, "recovery-resume-all", "Resume all", "primary",
          { small: true, disabled: this.busy || this.reading, onClick: (_e, cx) => this.resumeSaved(interrupted, true, cx) }))))
      .child(card(t, ...(rows.length
        ? rows.map(row => this.session(t, row, addresses.get(row.terminalId), running))
        : [div().px(12).py(16).text_size(12.5).text_color(t.muted).child("New sessions will appear here.")])))
      .when(Boolean(this.notice), el => el.child(this.noticeLine(t)));
    // The notice goes under the sessions, or under the switch while there are none.
    return v_flex().id("session-recovery").w_full().text_color(t.foreground)
      .child(v_flex().id("recovery-body").w_full().gap(28)
        .child(section(t, "Session recovery", this.controls(t),
          this.error && note(t, this.error, t.failed_text),
          !showSessions && this.noticeLine(t)))
        .when(Boolean(showSessions), el => el.child(sessions())));
  }
}
