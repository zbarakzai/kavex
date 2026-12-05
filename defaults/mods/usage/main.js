import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, openOverlay, props, run, setShared, shared, theme } from "herdr";
import { checking, NEAR, POPOVER_HEIGHT, POPOVER_WIDTH, subscriptions } from "./usage-meta.js";
import { agentLogo, look, MONO } from "./look.js";
import { loader } from "./loader.js";

const ICONS = "mods/workspace-chrome/icons";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * 24 * 60;
// The popover as the Popovers board draws it: 14 px around, 8 px between the title row, the
// provider cards and the buttons.
const PAD = 14;
const GAP = 8;
const HEADER = 34;
const FOOTER = 36;
const ROOM = POPOVER_HEIGHT - 2 * PAD - HEADER - FOOTER - 2 * GAP;
const CARD_PAD = 12;
const LOGO = 26;
const LOGO_GAP = 10;
const CHIP_LINE = 16;
const CHIP_GAP = 6;
const DIALOG_WIDTH = 600, DIALOG_HEIGHT = 460;
const DISPLAY_OPTIONS = [["used", "Used"], ["remaining", "Left"]];
const DETAIL_WIDTH = POPOVER_WIDTH - 2 * PAD - 2 * PAD;

const rowId = (row) => `${row.agent}-${row.who ?? row.machine ?? "local"}`;
const limitId = (row, limit) => `${rowId(row)}-${limit.key ?? limit.label}`;

const displayPreference = () => shared("usage.presentation")?.display === "remaining" ? "remaining" : "used";
const chooseDisplay = (display) => setShared("usage.presentation", { display });

function percent(used, display = "used") {
  if (!Number.isFinite(used)) return 0;
  const clamped = Math.round(Math.max(0, Math.min(100, used)));
  return display === "remaining" ? 100 - clamped : clamped;
}

function duration(ms) {
  if (ms <= 0) return "now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  const hours = Math.floor(ms / HOUR);
  const minutes = Math.floor((ms % HOUR) / MINUTE);
  if (ms < DAY) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  const days = Math.floor(ms / DAY), rest = hours % 24;
  return rest ? `${days}d ${rest}h` : `${days}d`;
}

function resetLabel(at, now, long = false) {
  if (!Number.isFinite(at)) return null;
  const remaining = duration(at - now);
  if (!long) return remaining;
  return remaining === "now" ? "Resets now" : `Resets in ${remaining}`;
}

const timed = (limits) => limits.map((limit) => limit.resetsAt).filter(Number.isFinite);

function nextReset(limits, now) {
  const resets = timed(limits);
  const pending = resets.filter((at) => at > now);
  return resetLabel(Math.min(...(pending.length ? pending : resets)), now, true);
}

function relativeUpdate(at, now) {
  if (!Number.isFinite(at) || !at) return "Not yet updated";
  const elapsed = now - at;
  if (elapsed < MINUTE) return "Updated just now";
  const since = elapsed < HOUR ? `${Math.floor(elapsed / MINUTE)}m` : `${Math.floor(elapsed / HOUR)}h`;
  return `Updated ${since} ago`;
}

function planLabel(plan) {
  return plan && !/^unknown$/i.test(plan) ? String(plan).replaceAll("_", " ") : null;
}

const scoped = (row, limit) => limit.scoped || (row.agent === "claude" && /^fable(?: weekly)?$/i.test(limit.label));
const primaryLimits = (row) => row.limits.filter((limit) => !scoped(row, limit));
const rank = (row) => Math.max(-1, ...primaryLimits(row).map((limit) => percent(limit.used)));

function shortLabel(limit) {
  const { minutes, label } = limit;
  if (!minutes || limit.scoped || (label && !/^((this )?(week|month)|weekly|monthly|\d+ (minutes?|hours?|days?))$/i.test(label))) return label ?? "Usage";
  if (minutes === WEEK) return "wk";
  if (minutes % WEEK === 0) return `${minutes / WEEK}wk`;
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

const localOpenCode = (row) => row.agent === "opencode" && !row.machine;
const consentKey = (row) => row.machine ? `${row.agent}|${row.machine}` : row.agent;

function consent(row) {
  return localOpenCode(row) ? shared("usage.opencode") : shared("usage.consent")?.[consentKey(row)];
}

function consentDomain(row) {
  return row.consentDomain ?? (localOpenCode(row) ? "opencode.ai" : null);
}

function status(row, pending) {
  if (row.ask) {
    const answer = consent(row);
    if (answer === true) return "Loading usage…";
    return answer === false ? "Usage access declined" : "Connect usage";
  }
  if (row.state === "signed-out" || row.state === "missing-credentials" || row.state === "sign-in") return "not signed in";
  if (row.failed || row.state === "error") return row.error ?? "Could not check";
  if (row.expired) return "Refresh needed";
  if (row.state === "unavailable" || row.state === "unsupported") return row.error ?? "Usage unavailable";
  if ((row.state === "fetching" || row.state === "idle" || row.state === "loading" || pending) && !row.checkedAt) return "Loading usage…";
  if (row.balances?.length || Number.isFinite(row.extraUsage?.balance)) return "Balance available";
  return "No usage data";
}

// One colour for every provider's bar, amber once a limit is near: that's the person's to act on.
function miniBar(id, used, display, k, width, height = 4) {
  const fill = percent(used) >= NEAR ? k.blocked : k.accent;
  return div().w(width).h(height).flex_none().rounded_full().overflow_hidden().bg(k.hover_strong)
    .child(div().id(`bar-${id}`).h_full().w(width * percent(used, display) / 100)
      .rounded_full().bg(fill).transition("width", 240));
}

function value(used, display, size, k) {
  return div().flex_none().font_family(MONO).text_right().font_semibold().text_size(size).text_color(k.foreground)
    .child(`${percent(used, display)}%`);
}

function consentDescription(row) {
  if (row.agent === "opencode") {
    return "Kavex reads your OpenCode key and sends it only to opencode.ai, to ask for your Go plan's limits.";
  }
  return `Read the existing ${row.name} login for usage requests to ${consentDomain(row)}.`;
}
const icon = (name, size, color) => svg(`${ICONS}/${name}.svg`).size(size).flex_none().text_color(color);

// The keyboard's place in the popover: a 1 px accent ring that is clear the rest of the time.
const ring = (el, on, k) => el.border_1().border_color(on ? k.accent : k.clear);

// The design's buttons: 30 px pills (small 26), primary solid, secondary on the pill grey.
function pill(k, id, label, { primary = false, small = false, title = null, selected = false, glyph = null, onClick }) {
  const h = small ? 26 : 30;
  return ring(h_flex().id(id).h(h).px(small ? 10 : 13).gap(6).flex_none().items_center().justify_center().rounded(h / 2), selected, k)
    .bg(primary ? k.solid : k.pill).text_color(primary ? k.solid_foreground : k.foreground).text_size(small ? 12 : 13)
    .when(primary, (el) => el.font_semibold())
    .accessibility_label(title ?? label).cursor_pointer().hover((el) => el.opacity(0.88)).on_click(onClick)
    .when(Boolean(glyph), (el) => el.child(glyph))
    .child(label);
}

function detailMetric(row, limit, display, k) {
  const id = limitId(row, limit);
  return h_flex().id(`limit-${id}`).flex_none().items_center().gap(6)
    .child(div().text_size(12).text_color(k.muted).child(shortLabel(limit)))
    .child(miniBar(id, limit.used, display, k, 28))
    .child(value(limit.used, display, 11, k));
}

function detailWindow(row, limit, display, k, now, width) {
  const id = `detail-${limitId(row, limit)}`;
  const reset = resetLabel(limit.resetsAt, now, true);
  return v_flex().id(`limit-${id}`).gap(6)
    .child(h_flex().items_center().gap(8)
      .child(h_flex().flex_1().min_w(0).items_center().gap(4)
        .child(div().min_w(0).truncate().child(limit.label))
        .when(Boolean(reset), (el) => el.child(div().flex_none().text_color(k.muted).child(`· ${reset.toLowerCase()}`))))
      .child(value(limit.used, display, 12, k)))
    .child(miniBar(id, limit.used, display, k, width, 7));
}

function visibleEntries(entries, machine) {
  if (machine === undefined) return entries;
  return Object.fromEntries(Object.entries(entries ?? {}).filter(([, row]) => (row.machine ?? null) === machine));
}

function balanceRows(row, k) {
  const extra = row.extraUsage;
  const balances = [...(row.balances ?? [])];
  if (Number.isFinite(extra?.balance)) {
    balances.push({ label: extra.label ?? "Extra usage balance", amount: extra.balance, currency: extra.currency ?? extra.currencyCode });
  }
  return balances.filter(({ amount }) => Number.isFinite(amount)).map(({ label, amount, currency }) =>
    h_flex().justify_between().items_center().gap(8)
      .child(div().min_w(0).truncate().child(label))
      .child(div().flex_none().font_family(MONO).text_size(12).child(currency ? `${currency} ${amount.toFixed(2)}` : String(amount))));
}

// A provider's or an account's card: the card grey, radius 14.
const card = (k) => v_flex().flex_none().rounded(14).bg(k.card);

export default class Usage extends View {
  init(_props, cx) {
    const config = props() ?? {};
    this.from = config.from;
    this.overlay = config.overlay;
    this.page = config.page ?? "roster";
    this.machine = config.machine;
    this.providerKey = config.provider;
    this.selected = null;
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (this.page === "roster") run("workspace-chrome.check-usage");
  }

  close() {
    if (this.from) setShared("popup.closed", { from: this.from, at: Date.now() });
  }

  openDetail(row, cx) {
    this.providerKey = rowId(row);
    this.page = "provider";
    this.selected = null;
    cx.notify();
  }

  back(cx) {
    this.page = "roster";
    this.selected = this.providerKey;
    cx.notify();
  }

  openPage(page) {
    if (this.overlay) closeOverlay(this.overlay);
    openOverlay({
      mod: "usage", kind: "dialog", width: DIALOG_WIDTH, height: DIALOG_HEIGHT,
      props: { page, ...(this.machine !== undefined && { machine: this.machine }) },
    });
  }

  scheduleClock(cx, rows, now) {
    const resets = timed(rows.flatMap((row) => row.limits)).filter((at) => at > now);
    const nextResetTick = Math.min(...resets.map((at) => (at - now) % (at - now >= DAY ? HOUR : MINUTE) + 1));
    const showsUpdate = this.page === "provider" && rows.some((row) => rowId(row) === this.providerKey && row.checkedAt);
    const delay = Math.min(nextResetTick, showsUpdate ? MINUTE - now % MINUTE : Infinity);
    const next = now + delay;
    if (!Number.isFinite(delay) || this.nextClock === next) return;
    this.nextClock = next;
    cx.timer.after(delay, (clock) => {
      if (this.nextClock !== next) return;
      this.nextClock = null;
      clock.notify();
    });
  }

  // The segmented control (Components board, small): a well tray, the chosen segment on the pill grey.
  displayPicker(current, k) {
    return h_flex().id("usage-display").flex_none().p(3).gap(2).items_center()
      .role("list_box").accessibility_label("Percentage display")
      .rounded(12).bg(k.well)
      .children(DISPLAY_OPTIONS.map(([value, text]) => {
        const selected = value === current, optionId = `usage-${value}`;
        return ring(h_flex().id(optionId).h(24).px(10).items_center().rounded(9), this.selected === optionId, k)
          .role("list_box_option").accessibility_label(text).aria_selected(selected)
          .cursor_pointer()
          .when(selected, (el) => el.bg(k.pill).text_color(k.foreground))
          .when(!selected, (el) => el.text_color(k.text_secondary).hover((st) => st.text_color(k.foreground)))
          .on_click(() => chooseDisplay(value))
          .child(text);
      }));
  }

  displayActions() {
    return DISPLAY_OPTIONS.map(([value]) => [`usage-${value}`, () => chooseDisplay(value)]);
  }

  rosterRow(row, display, k, now, pending) {
    const id = rowId(row);
    const showDetails = row.limits.length > 0;
    const plan = planLabel(row.plan), reset = showDetails && nextReset(row.limits, now);
    const text = row.limits.length ? null : status(row, pending);
    // 11 px inside the ring keeps the card's 12 px padding.
    return ring(card(k).id(`usage-row-${id}`).p(CARD_PAD - 1).gap(8), this.selected === id, k)
      .cursor_pointer().accessibility_label(`${row.name} usage details`)
      .hover((el) => el.bg(k.raised))
      .on_click((_event, cx) => this.openDetail(row, cx))
      .child(h_flex().items_center().gap(LOGO_GAP)
        .child(agentLogo(row, LOGO, k))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(h_flex().items_center().min_w(0).gap(6)
            .child(div().min_w(0).truncate().font_medium().child(row.name))
            .when(Boolean(plan), (el) => el.child(div().min_w(0).truncate().text_size(12).text_color(k.muted).child(`· ${plan}`))))
          .when(Boolean(row.place || text || (row.failed && row.limits.length)), (el) => el.child(
            h_flex().min_w(0).gap(5).text_size(12).text_color(k.muted)
              .when(Boolean(row.place), (line) => line.child(div().min_w(0).truncate().child(row.place)))
              .when(Boolean(text), (line) => line.child(div().min_w(0).truncate().child(text)))
              .when(Boolean(row.failed && row.limits.length), (line) => line.child(div().flex_none().child("Cached"))))))
        .when(Boolean(reset), (el) => el.child(div().flex_none().text_size(12).text_color(k.muted).child(reset)))
        .child(icon("chevron-right", 12, k.muted)))
      .when(showDetails, (el) => el.child(h_flex().pl(LOGO + LOGO_GAP).flex_wrap().gap_x(14).gap_y(CHIP_GAP)
        .children(row.limits.map((limit) => detailMetric(row, limit, display, k)))));
  }

  footer(pending, k) {
    const link = (id, label, title, page) => pill(k, id, label, { title, selected: this.selected === id, onClick: () => this.openPage(page) });
    return h_flex().h(FOOTER).flex_none().pt(6).gap(6).items_center()
      .child(link("usage-history", "History", "Usage history", "history"))
      .child(link("usage-accounts", "Accounts", "Manage accounts", "accounts"))
      .child(div().flex_1())
      .child(pill(k, "usage-refresh", "Refresh", {
        primary: true, title: "Refresh rate limits", selected: this.selected === "usage-refresh",
        // The spinner shows a check is running; a press then still queues one more.
        glyph: h_flex().size(16).flex_none().items_center().justify_center()
          .child(pending ? loader(k.solid_foreground, 14) : icon("refresh", 16, k.solid_foreground)),
        onClick: () => run("workspace-chrome.refresh-usage"),
      }));
  }

  answer(row, answer) {
    if (localOpenCode(row)) {
      setShared("usage.opencode", answer);
      if (answer && row.ask) run("workspace-chrome.allow-opencode");
      else run("workspace-chrome.refresh-usage");
    } else {
      setShared("usage.consent", { ...(shared("usage.consent") ?? {}), [consentKey(row)]: answer });
      run("workspace-chrome.refresh-usage");
    }
  }

  consentActions(row) {
    const answer = consent(row);
    const key = rowId(row);
    return [
      ...(answer == null ? [[`usage-not-now-${key}`, "Not now", false]] : []),
      [`usage-${answer === true ? "disconnect" : "allow"}-${key}`, answer === true ? "Disconnect" : "Allow", answer !== true],
    ];
  }

  consentButtons(row, k, small = false) {
    return h_flex().flex_none().justify_end().items_center().gap(8)
      .children(this.consentActions(row).map(([id, label, accepted]) =>
        pill(k, id, label, { primary: accepted, small, selected: this.selected === id, onClick: () => this.answer(row, accepted) })));
  }

  consentControls(row, k) {
    return card(k).id(`usage-consent-${rowId(row)}`).gap(12).p(14)
      .child(div().line_height("19px").text_color(k.text_secondary).child(consentDescription(row)))
      .child(this.consentButtons(row, k));
  }

  roster(rows, usage, display, k, now) {
    const pending = checking(usage, now), sorted = [...rows].sort((a, b) => rank(b) - rank(a));
    const estimated = rows.reduce((sum, row) => {
      const metricWidth = row.limits.reduce((width, limit) => width + shortLabel(limit).length * 6 + 76, 0);
      const lines = Math.ceil(metricWidth / (POPOVER_WIDTH - 2 * PAD - 2 * CARD_PAD - LOGO - LOGO_GAP));
      return sum + 2 * CARD_PAD + 36 + GAP + (lines ? GAP + lines * CHIP_LINE + (lines - 1) * CHIP_GAP : 0);
    }, 0);
    const list = v_flex().id("usage-rows").w_full().gap(GAP)
      .when(estimated > ROOM, (el) => el.h(ROOM).min_h(0).overflow_y_scrollbar())
      .when(!sorted.length, (el) => el.child(card(k).p(14).text_color(k.muted)
        .child(pending || !usage.checkedAt ? "Loading usage…" : "No usage data")))
      .children(sorted.map((row) => this.rosterRow(row, display, k, now, pending)));
    this.actions = [
      ...this.displayActions(),
      ...sorted.map((row) => [rowId(row), (cx) => this.openDetail(row, cx), true]),
      ["usage-history", () => this.openPage("history")],
      ["usage-accounts", () => this.openPage("accounts")],
      ["usage-refresh", () => run("workspace-chrome.refresh-usage")],
    ];
    return v_flex().id("usage").w_full().min_h(0).p(PAD).gap(GAP)
      .child(h_flex().h(HEADER).flex_none().px(2).pb(4).gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(14).font_semibold().child("Usage limits"))
        .child(this.displayPicker(display, k)))
      .child(list)
      .child(this.footer(pending, k));
  }

  provider(row, usage, display, k, now) {
    const hasConsentControl = Boolean(row && consentDomain(row));
    const pending = checking(usage, now);
    this.actions = [
      ["usage-back", (cx) => this.back(cx)],
      ...this.displayActions(),
      ...(hasConsentControl ? this.consentActions(row).map(([id, , answer]) => [id, () => this.answer(row, answer)]) : []),
      ["usage-history", () => this.openPage("history")],
      ["usage-accounts", () => this.openPage("accounts")],
      ["usage-refresh", () => run("workspace-chrome.refresh-usage")],
    ];
    const body = v_flex().id("usage-provider-body").w_full().gap(GAP);
    if (row) {
      // The provider and its plan, over where the reading is from and how old it is.
      const title = [row.name, planLabel(row.plan)].filter(Boolean).join(" · ");
      const updated = h_flex().min_w(0).gap(5).text_size(12).text_color(k.muted)
        .when(Boolean(row.place), (line) => line.child(div().min_w(0).truncate().child(row.place)).child(div().flex_none().child("·")))
        .child(div().flex_none().child(relativeUpdate(row.checkedAt, now)));
      const retry = resetLabel(row.retryAt, now);
      const failed = row.failed || row.state === "error", reading = row.limits.length > 0;
      const stale = failed && reading, retrying = Boolean(retry) && retry !== "now";
      const balances = balanceRows(row, k);
      const estimated = 2 * PAD + LOGO + row.limits.length * 44 + balances.length * 32 +
        (hasConsentControl ? 112 : 0) + (stale || retrying ? 26 : 0) + (stale && row.error ? 20 : 0);
      body.when(estimated > ROOM, (el) => el.h(ROOM).min_h(0).overflow_y_scrollbar())
        .child(card(k).gap(14).p(14).accessibility_label(`${row.name} usage`)
          .child(h_flex().items_center().gap(LOGO_GAP)
            .child(agentLogo(row, LOGO, k))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().min_w(0).truncate().font_medium().child(title))
              .child(updated)))
          .when(!reading && !balances.length, (el) => el.child(div().text_color(k.muted).child(status(row, pending))))
          .children(row.limits.map((limit) => detailWindow(row, limit, display, k, now, DETAIL_WIDTH)))
          .children(balances))
        .when(stale || retrying, (el) => el.child(h_flex().flex_none().px(2).gap(8).items_center().text_size(12)
          .child(div().flex_1().min_w(0).text_color(k.failed_text).when(stale, (line) => line.child("Refresh failed · showing cached data")))
          .when(retrying, (line) => line.child(div().flex_none().text_color(k.muted).child(`Retry in ${retry}`)))))
        .when(stale && Boolean(row.error), (el) => el.child(div().px(2).text_size(12).text_color(k.muted).child(row.error)))
        .when(hasConsentControl, (el) => el.child(this.consentControls(row, k)));
    } else {
      body.child(card(k).p(14).text_color(k.muted).child("No usage data"));
    }
    const back = ring(h_flex().id("usage-back").h(28).pl(4).pr(8).gap(6).flex_none().items_center().rounded(9), this.selected === "usage-back", k)
      .accessibility_label("Back to usage limits").cursor_pointer().text_color(k.text_secondary)
      .hover((el) => el.text_color(k.foreground)).on_click((_event, cx) => this.back(cx))
      .child(icon("chevron-left", 12, k.text_secondary)).child("Usage limits");
    return v_flex().id("usage-provider").w_full().min_h(0).p(PAD).gap(GAP)
      .child(h_flex().h(HEADER).w_full().flex_none().pb(4).gap(8).items_center()
        .child(back)
        .child(div().flex_1())
        .child(this.displayPicker(display, k)))
      .child(body)
      .child(this.footer(pending, k));
  }

  // The dialogs' frame: 20 px inside, the 15 / 600 title and a close button.
  dialog(page, title, content, k, { tools = null, gap = 0 } = {}) {
    const close = ring(h_flex().id("usage-close").size(26).flex_none().items_center().justify_center().rounded(8), this.selected === "usage-close", k)
      .accessibility_label("Close").cursor_pointer().text_color(k.text_secondary)
      .hover((s) => s.bg(k.card).text_color(k.foreground))
      .on_click(() => closeOverlay(this.overlay))
      .child(icon("close", 16, k.text_secondary));
    return v_flex().id(`usage-${page}-page`).size_full().min_h(0).p(20).gap(14)
      .child(h_flex().flex_none().gap(10).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child(title))
        .when(Boolean(tools), (el) => el.child(tools))
        .child(close))
      .child(v_flex().id(`usage-${page}-list`).flex_1().min_h(0).overflow_y_scrollbar().gap(gap).children(content));
  }

  history(rows, usage, display, k) {
    const readings = Object.entries(shared("usage.history") ?? {}).flatMap(([id, snapshots]) => {
      const [agent, machine] = id.split("|");
      if (this.machine !== undefined && (machine || null) !== this.machine) return [];
      const provider = usage.entries?.[id] ?? rows.find((entry) => entry.agent === agent) ?? { agent, name: agent };
      return snapshots.filter((sample) => Number.isFinite(sample.at))
        .map((sample) => ({ ...sample, provider, machine, id }));
    }).sort((a, b) => b.at - a.at);

    const days = new Map();
    for (const reading of readings) {
      const day = new Date(reading.at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
      if (!days.has(day)) days.set(day, []);
      days.get(day).push(reading);
    }
    // A date as a section label, then one 34 px row per reading: where, its windows, and when.
    const content = [...days].flatMap(([day, samples], index) => [
      div().flex_none().px(10).pt(index ? 10 : 4).pb(4).text_size(12).font_semibold().text_color(k.label).child(day),
      ...samples.map(({ at, limits, provider, machine, id }) =>
        h_flex().id(`usage-history-${id}-${at}`).w_full().h(34).flex_none().px(10).gap(10).items_center().rounded(9)
          .hover((el) => el.bg(k.card))
          .child(h_flex().flex_1().min_w(0).gap(4)
            .child(div().flex_none().child(provider.name))
            .child(div().min_w(0).truncate().child(`· ${machine || "This computer"}`)))
          .child(h_flex().flex_none().gap(12).children(limits.map((limit) => detailMetric(provider, limit, display, k))))
          .child(div().w(44).flex_none().text_right().font_family(MONO).text_size(11).text_color(k.muted)
            .child(new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })))),
    ]);
    if (!content.length) {
      content.push(div().px(4).py(12).text_color(k.muted).child("No usage history yet"));
    }
    this.actions = [...this.displayActions(), ["usage-close", () => closeOverlay(this.overlay)]];
    return this.dialog("history", "Usage history", content, k, { tools: this.displayPicker(display, k), gap: 2 });
  }

  accounts(rows, usage, k, now) {
    this.actions = [
      ["usage-close", () => closeOverlay(this.overlay)],
      ...rows.filter(consentDomain).flatMap((row) =>
        this.consentActions(row).map(([id, , answer]) => [id, () => this.answer(row, answer)])),
    ];
    const pending = checking(usage, now);
    const content = rows.map((row) => {
      const connected = row.limits.length ? relativeUpdate(row.checkedAt, now) : status(row, pending);
      const detail = [connected, row.place, planLabel(row.plan)].filter(Boolean).join(" · ");
      const asks = Boolean(consentDomain(row));
      return card(k).id(`usage-account-${row.agent}-${row.machine ?? "local"}`).p(12).gap(10)
        .child(h_flex().w_full().items_center().gap(LOGO_GAP)
          .child(agentLogo(row, LOGO, k))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().truncate().font_medium().child(row.name))
            .child(div().truncate().text_size(12).text_color(k.muted).child(detail)))
          .when(asks, (el) => el.child(this.consentButtons(row, k, true))))
        .when(asks, (item) => item.child(div().id(`usage-consent-${rowId(row)}`).pl(LOGO + LOGO_GAP).text_size(12)
          .line_height("17px").text_color(k.text_secondary).child(consentDescription(row))));
    });
    if (!content.length) {
      content.push(div().px(4).py(12).text_color(k.muted).child("No usage accounts configured"));
    }
    return this.dialog("accounts", "Manage accounts", content, k, { gap: 8 });
  }

  keyDown(event, cx) {
    const actions = this.actions ?? [];
    const index = actions.findIndex(([id]) => id === this.selected);
    if (event.key === "left" && this.page === "provider") {
      this.back(cx);
    } else if ((event.key === "up" || event.key === "down") && actions.length) {
      const offset = event.key === "down" ? 1 : -1;
      const next = index < 0 ? (offset > 0 ? 0 : actions.length - 1) : (index + offset + actions.length) % actions.length;
      this.selected = actions[next][0];
      cx.notify();
    } else if (index >= 0 && (event.key === "enter" || event.key === "space" || (event.key === "right" && actions[index][2]))) {
      actions[index][1](cx);
    } else {
      return;
    }
    cx.stop_propagation();
  }

  render(cx) {
    const k = look(theme()), now = Date.now(), usage = shared("usage") ?? {}, display = displayPreference();
    const rows = subscriptions(visibleEntries(usage.entries, this.machine), now, this.page !== "accounts");
    this.scheduleClock(cx, rows, now);
    let page;
    switch (this.page) {
      case "provider": page = this.provider(rows.find((row) => rowId(row) === this.providerKey), usage, display, k, now); break;
      case "history": page = this.history(rows, usage, display, k); break;
      case "accounts": page = this.accounts(rows, usage, k, now); break;
      default: page = this.roster(rows, usage, display, k, now);
    }
    return page.text_size(13).text_color(k.foreground).track_focus(this.focus).on_key_down((event, cx) => this.keyDown(event, cx));
  }
}
