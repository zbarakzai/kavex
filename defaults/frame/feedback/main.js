import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { theme, props, closeOverlay, feedbackPreview, feedbackPasteImage, feedbackPickImages, feedbackAttachImages, feedbackClearImages, sendFeedback } from "herdr";
import { button, iconButton, inputFrame, kx, look, MONO } from "./look.js";

const MAX_SHOTS = 3;
const I = (name) => `mods/workspace-chrome/icons/${name}.svg`;
const keep = (_e, cx) => cx.stop_propagation();

export default class Feedback extends View {
  init(_props, cx) {
    this.message = TextareaState.new({ value: props()?.message ?? "", placeholder: "What happened? What did you expect?", rows: 4 });
    this.email = InputState.new({ placeholder: "Email (optional)" });
    this.message.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    this.email.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    // A paste with no text: a screenshot, if the clipboard holds one.
    this.message.on("paste_other", (_e, cx) => {
      if (this.shots.length >= MAX_SHOTS) this.error = "Up to 3 screenshots.";
      else this.add([feedbackPasteImage()].filter(Boolean));
      cx.notify();
    });
    // Which field has the keyboard: its frame turns the accent.
    this.focus = "message";
    for (const [name, state] of [["message", this.message], ["email", this.email]]) {
      state.on("focus", (_e, cx) => { this.focus = name; cx.notify(); });
      state.on("blur", (_e, cx) => { if (this.focus === name) this.focus = null; cx.notify(); });
    }
    feedbackClearImages();
    this.shots = [];
    this.sending = false;
    this.sent = false;
    this.error = null;
    this.handle = cx.focus_handle();
    this.message.focus();
  }

  close() { closeOverlay(props()?.overlay); }

  /** Takes `{ path }`s up to the limit; the first `{ error }` is shown. */
  add(results) {
    this.error = null;
    for (const r of results) {
      if (r.error) this.error = r.error;
      else if (this.shots.length >= MAX_SHOTS) this.error = "Up to 3 screenshots.";
      else this.shots.push(r.path);
    }
  }

  pick(cx) {
    cx.spawn(async (cx) => {
      try { this.add(await feedbackPickImages()); }
      catch (e) { this.error = String(e.message ?? e); }
      cx.notify();
    });
  }

  // 72 px thumbnails, each with its x on the corner, then Add screenshot while there's room.
  shots_row(k) {
    const thumb = (path, i) => div().id(`shot-${i}`).relative().flex_none()
      .child(div().h(72).min_w(72).rounded(10).overflow_hidden().bg(k.well).child(image(path).h(72)))
      .child(h_flex().id(`shot-x-${i}`).absolute().top(-6).right(-6).size(18).rounded(9).items_center().justify_center()
        .bg(k.hover_strong).text_color(k.foreground).cursor_pointer().accessibility_label("Remove screenshot")
        .on_click((_e, cx) => { this.shots.splice(i, 1); this.error = null; cx.notify(); })
        .child(svg(I("heroicons/x-mark")).size(16)));
    return h_flex().w_full().flex_none().pt(this.shots.length ? 6 : 0).gap(12).items_center()
      .children(this.shots.map(thumb))
      .when(this.shots.length < MAX_SHOTS, (el) => el.child(button(k, "feedback-add", "Add screenshot", "secondary", { icon: I("heroicons/plus"), onClick: (_e, cx) => this.pick(cx) })));
  }

  send(body, cx) {
    if (this.sending || this.sent) return;
    this.sending = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try { this.error = await sendFeedback(body, this.shots); this.sent = !this.error; }
      catch (e) { this.error = String(e.message ?? e); }
      this.sending = false;
      cx.notify();
    });
  }

  // The form: what's asked, and exactly what would leave.
  form(k, preview) {
    const label = (text) => div().text_color(k.text_secondary).child(text);
    const field = (title, el) => v_flex().w_full().flex_none().gap(6).child(label(title)).child(el);
    return v_flex().id("feedback-body").flex_1().min_h(0).overflow_y_scrollbar().px(20).gap(14)
      .when(!preview.available, (el) => el.child(div().flex_none().text_color(k.failed_text).child("Kavex can't send feedback yet.")))
      .when(props()?.from === "agent", (el) => el.child(h_flex().flex_none().px(12).py(9).gap(8).items_center().rounded(10)
        .bg(k.accent_text_soft).text_color(k.accent_text)
        .child(svg(kx("info")).size(16).flex_none())
        .child("Drafted by an agent: read it before sending")))
      .child(field("Your message (up to 4000 characters). Paste or drop screenshots, up to 3.",
        Textarea.new(this.message).w_full().h(96).px(12).py(10).rounded(10).bg(k.well).border_1()
          .border_color(this.focus === "message" ? k.accent : k.border).line_height("20px").text_color(k.foreground)))
      .child(this.shots_row(k))
      .child(field("Email: only if you want a reply",
        inputFrame(k, { focused: this.focus === "email" }).w_full().child(Input.new(this.email).flex_1().h_full().text_color(k.foreground))))
      .child(field("What we send: exactly this JSON, plus the screenshots above. No logs or install ID.",
        v_flex().w_full().px(12).py(10).rounded(10).bg(k.well).font_family(MONO).text_size(11.5).text_color(k.text_secondary)
          .children(JSON.stringify(preview.body, null, 2).split("\n").map((line) => div().line_height("18px").child(line)))));
  }

  sentNote(k) {
    return v_flex().flex_1().min_h(0).px(20).gap(10).items_center().justify_center()
      .child(h_flex().size(44).rounded(22).items_center().justify_center().bg(k.status.done.bg).text_color(k.done)
        .child(svg(kx("check")).size(16)))
      .child(div().font_medium().child("Sent. Thanks for helping us improve Kavex."));
  }

  render(cx) {
    const k = look(theme());
    const preview = feedbackPreview(this.message.value(), this.email.value(), this.shots.length);
    const disabled = !preview.available || !this.message.value().trim();
    return v_flex().id("feedback").track_focus(this.handle).w_full().min_h(0).h(650).text_size(13).text_color(k.foreground)
      .on_drop((e, cx) => {
        if (this.sending || this.sent) return;
        if (this.shots.length >= MAX_SHOTS) this.error = "Up to 3 screenshots.";
        else this.add(feedbackAttachImages(e.paths.slice(0, MAX_SHOTS - this.shots.length)));
        cx.notify();
      })
      .on_key_down((e, cx) => { if (e.key === "escape") { this.close(); cx.stop_propagation(); } })
      // The title drags the window; everything below keeps its presses (selecting text).
      .child(h_flex().flex_none().pl(20).pr(14).pt(17).pb(14).gap(10).items_center().cursor_grab()
        .child(div().flex_1().min_w(0).text_size(15).font_semibold().child("Send feedback"))
        .child(iconButton(k, "feedback-close", I("heroicons/x-mark"), { label: "Close", onClick: () => this.close() }).on_mouse_down("left", keep)))
      .child(v_flex().flex_1().min_h(0).on_mouse_down("left", keep)
        .child(this.sent ? this.sentNote(k) : this.form(k, preview)))
      .when(Boolean(this.error), (el) => el.child(div().flex_none().px(20).pt(10).text_size(12).text_color(k.failed_text).child(this.error)))
      // Once it's sent, Done is the one way on.
      .child(h_flex().flex_none().px(20).pt(18).pb(20).gap(8).justify_end().on_mouse_down("left", keep)
        .child(this.sent
          ? button(k, "feedback-cancel", "Done", "primary", { onClick: () => this.close() })
          : button(k, "feedback-cancel", "Cancel", "ghost", { onClick: () => this.close() }))
        .when(!this.sent, (el) => el.child(this.sending
          ? button(k, "feedback-send", "Sending…", "secondary", { busy: true })
          : button(k, "feedback-send", "Send", "primary", { disabled, onClick: (_e, cx) => this.send(preview.body, cx) }).when(!disabled, (b) => b.font_semibold()))));
  }
}
