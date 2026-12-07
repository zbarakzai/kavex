import { div, svg } from "gpui-kit";
import * as ui from "gpui-base";
import { closeOverlay, notify, openOverlay, revealTerminalNote, run, theme, window } from "herdr";
import { button, iconButton, inputFrame, keyHint, kx, look, MONO } from "./look.js";
import { noteScope, noteSource, terminalScope } from "./notes-scope.js";
import { listNotes, saveNote } from "./notes-store.js";

// The Notes board: rows 9 px above and below their lines, 1 px apart.
const ROW_GAP = 1;
const LIST_HEIGHT = 313;
const COPY_COLUMN = 0.10;
const EDIT_WIDTH = 560;
const CLOSE = "mods/workspace-chrome/icons/close.svg";
const noteHeight = (note) => note.comment ? 56 : 38;
const firstLine = (text) => text.trimStart().split("\n", 1)[0];

const glyph = (name, color) => svg(kx(name)).size(16).flex_none().text_color(color);
const lineCount = (lines) => `${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
// The excerpt's height: its wrapped lines at 19 px, up to 160.
const excerptHeight = (lines) => Math.min(160, lines.reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / 62)), 0) * 19 + 20);
const mono = (k, id, text, height) => div().id(id).w_full().h(height).min_h(0).flex_shrink(1).overflow_y_scrollbar()
  .px(12).py(10).bg(k.well).font_family(MONO).text_size(12).line_height("19px").text_color(k.diff_text).child(text);

export class TerminalNotes {
  constructor(p, cx) {
    this.p = p;
    this.source = noteSource(p);
    this.items = [];
    this.at = 0;
    this.busy = p.notes !== "selection";
    if (!this.busy) return;
    this.focus = cx.focus_handle();
    this.mac = window()?.platform === "macos";
    // Which field has the keyboard: its frame turns the accent.
    const watch = (state, name) => {
      state.on("focus", (_e, cx) => { this.typing = name; cx.notify(); });
      state.on("blur", (_e, cx) => { if (this.typing === name) this.typing = null; cx.notify(); });
    };
    if (p.notes === "edit") {
      this.comment = ui.TextareaState.new({ placeholder: "What should you remember about this?", rows: 3 });
      this.comment.on("submit", (e, cx) => { if (e.secondary) this.save(cx); });
      watch(this.comment, "comment");
      this.comment.focus();
      this.typing = "comment";
    } else {
      this.scroll = ui.VirtualListScrollHandle.new();
      this.search = ui.InputState.new({ placeholder: "Search text or comments…" });
      this.search.on("change", (_e, cx) => this.moveTo(0, cx));
      this.search.on("submit", (_e, cx) => this.choose(this.matches()[this.at], cx));
      watch(this.search, "search");
      this.search.focus();
      this.typing = "search";
    }
    // Let the overlay mount before starting host calls that need its view context.
    cx.timer.after(0, (cx) => this.load(cx));
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try {
        this.scope = await noteScope(this.source);
        if (this.p.notes === "browse" && this.scope) {
          this.items = await listNotes(this.scope);
          if (this.scope.session) {
            this.runScope = terminalScope(this.source);
            if (this.runScope) this.runItems = await listNotes(this.runScope);
          }
        }
      } catch (error) {
        this.error = String(error?.message ?? error);
      }
      this.busy = false;
      cx.notify();
    });
  }

  close() { closeOverlay(this.p.overlay); }

  copy(text, cx) {
    cx.write_to_clipboard(text);
  }

  copyNote(note, cx) {
    this.copy(note.text, cx);
    const confirmation = { id: note.id };
    this.copied = confirmation;
    cx.notify();
    cx.timer.after(1300, (cx) => {
      if (this.copied !== confirmation) return;
      this.copied = null;
      cx.notify();
    });
  }

  edit() {
    const { text, anchor } = this.p;
    this.close();
    openOverlay({ mod: "agents", kind: "dialog", width: EDIT_WIDTH, props: { notes: "edit", source: this.source, text, anchor } });
  }

  sendToInput() {
    const text = `"${this.p.text}" `;
    const args = this.p.terminal ? { terminal: this.p.terminal, text } : { text };
    this.close();
    run("terminal.paste", args);
  }

  save(cx) {
    if (this.busy || !this.scope) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await saveNote(this.scope, { text: this.p.text, comment: this.comment.value().trimEnd(), anchor: this.p.anchor });
        this.close();
        notify({ title: "Note saved", level: "success" });
      } catch (error) {
        this.error = String(error?.message ?? error);
      }
      this.busy = false;
      cx.notify();
    });
  }

  currentItems() {
    return this.showTerminal ? this.runItems : this.items;
  }

  matches() {
    const q = this.search.value().trim().toLowerCase();
    return this.currentItems().filter((note) => !q || note.text.toLowerCase().includes(q) || note.comment.toLowerCase().includes(q));
  }

  choose(note, cx) {
    const terminal = this.source?.address;
    if (!note || !terminal || this.busy || this.revealing) return;
    const at = this.matches().indexOf(note);
    if (at < 0) return;
    this.at = at;
    this.revealing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const source = noteSource({ terminal });
        const current = this.showTerminal ? terminalScope(source) : await noteScope(source);
        const scope = this.showTerminal ? this.runScope : this.scope;
        if (JSON.stringify(current) === JSON.stringify(scope) && await revealTerminalNote(terminal, note.anchor ?? null, note.text)) {
          this.close();
          return;
        }
      } catch {}
      this.revealing = false;
      this.detail = note;
      this.focus.focus();
      cx.notify();
    });
  }

  moveTo(index, cx) {
    const last = this.matches().length - 1;
    this.at = Math.max(0, Math.min(last, index));
    if (last >= 0) this.scroll.scroll_to_item(this.at, "center");
    cx.notify();
  }

  keys(e, cx) {
    if (e.key === "escape") {
      if (this.detail) this.back(cx);
      else this.close();
      cx.stop_propagation();
      return;
    }
    if (this.comment && e.key === "enter" && (this.mac ? e.modifiers?.platform : e.modifiers?.control)) {
      cx.stop_propagation();
      this.save(cx);
    }
    if (this.search && !this.detail && !this.revealing && (e.key === "up" || e.key === "down")) {
      this.moveTo(this.at + (e.key === "up" ? -1 : 1), cx);
      cx.stop_propagation();
    }
  }

  // The selected output on a card: its name and line count over the monospace text on the well.
  excerpt(k, text, label) {
    const lines = text.split("\n");
    return ui.v_flex().w_full().min_h(0).flex_shrink(1).rounded(14).bg(k.card)
      .child(ui.h_flex().h(32).px(12).gap(8).flex_none().items_center()
        .child(glyph("term", k.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(k.text_secondary).child(label))
        .child(div().flex_none().font_family(MONO).text_size(11).text_color(k.muted).child(lineCount(lines))))
      .child(mono(k, "notes-excerpt", text, excerptHeight(lines)).rounded_b(14));
  }

  editor(k) {
    return [
      this.excerpt(k, this.p.text, "Selected output"),
      ui.v_flex().w_full().gap(6).flex_none()
        .child(ui.h_flex().items_center().gap(8)
          .child(div().font_medium().child("Comment"))
          .child(div().text_size(12).text_color(k.muted).child("Optional")))
        .child(ui.Textarea.new(this.comment).w_full().h(84).px(12).py(10).rounded(10)
          .accessibility_label("Optional comment").bg(k.well).border_1()
          .border_color(this.typing === "comment" ? k.accent : k.border)
          .line_height("20px").text_size(13).text_color(k.foreground)),
      ui.h_flex().w_full().mt(4).gap(8).items_center()
        .child(keyHint(k, [this.mac ? "⌘" : "Ctrl", "↵"], "Save"))
        .child(div().flex_1())
        .child(button(k, "cancel-note", "Cancel", "ghost", { onClick: () => this.close() }))
        .child(button(k, "save-note", "Save note", "primary", {
          icon: kx("check"), disabled: this.busy || !this.scope, onClick: (_e, cx) => this.save(cx),
        })),
    ];
  }

  // A saved note: the accent bar marks the keyboard's row; the comment over the excerpt's first
  // line; the copy button turns into a check once it has copied.
  row(k, note, active) {
    const copied = this.copied?.id === note.id;
    return ui.h_flex().id(note.id).h(noteHeight(note)).w_full().pl(10).gap(10).items_center().rounded(10)
      .when(active, (el) => el.bg(k.card))
      .cursor_pointer().hover((el) => el.bg(active ? k.card : k.hover))
      .child(div().w(2).h(note.comment ? 28 : 18).flex_none().rounded(1).when(active, (el) => el.bg(k.accent)))
      .child(ui.v_flex().flex_1().min_w(0).gap(3)
        .when(Boolean(note.comment), (el) => el.child(div().truncate().line_height("18px").child(firstLine(note.comment))))
        .child(div().truncate().font_family(MONO).text_size(11.5).line_height("17px")
          .text_color(note.comment ? k.muted : k.foreground).child(firstLine(note.text))))
      .child(ui.h_flex().w(`${COPY_COLUMN * 100}%`).h_full().flex_none().pr(6).items_center().justify_end()
        .accessibility_label(copied ? "Copied" : "Copy saved text")
        .child(ui.h_flex().size(26).items_center().justify_center().rounded(8)
          .text_color(copied ? k.done : k.text_secondary).hover((el) => el.bg(k.hover_strong).text_color(k.foreground))
          .child(svg(kx(copied ? "check" : "copy")).size(16).flex_none())));
  }

  list(k, matches) {
    // Give the viewport its height so the dialog's fit-to-content pass leaves room for the rows.
    const sizes = matches.map((note) => noteHeight(note) + ROW_GAP);
    const height = sizes.reduce((a, b) => a + b, 0);
    return div().id("notes-list").w_full().relative().h(Math.min(LIST_HEIGHT, height)).min_h(0).flex_shrink(1)
      // Virtual rows share one click handler. The press location identifies the copy column.
      .on_mouse_down("left", (e) => {
        this.copyPressed = Boolean(e.bounds && e.local_position?.x >= e.bounds.width * (1 - COPY_COLUMN));
      })
      .child(ui.v_virtual_list("notes-items", matches.length, sizes, (i) => matches[i].id, (range) =>
        matches.slice(range.start, range.end).map((note, i) =>
          div().h(sizes[range.start + i]).pb(ROW_GAP).child(this.row(k, note, range.start + i === this.at))))
        .size_full().track_scroll(this.scroll)
        .on_item_click((id, cx) => {
          const note = matches.find((note) => note.id === id);
          const copy = this.copyPressed;
          this.copyPressed = false;
          if (!note) return;
          if (copy) this.copyNote(note, cx);
          else this.choose(note, cx);
        }))
      .when(height > LIST_HEIGHT, (el) => el.child(ui.Scrollbar.vertical("notes-items").viewport_from_layout().absolute().inset_0()));
  }

  library(k) {
    if (this.detail) {
      const lines = this.detail.text.split("\n");
      return [
        ...(this.detail.comment ? [div().text_size(14).child(this.detail.comment)] : []),
        ui.v_flex().w_full().min_h(0).flex_shrink(1).gap(6)
          .child(div().flex_none().text_size(12).font_semibold().text_color(k.muted).child("Saved output"))
          .child(mono(k, "notes-excerpt", this.detail.text, excerptHeight(lines)).rounded(10)),
        div().text_size(12).text_color(k.muted).child("The original output is unavailable in this terminal."),
        ui.h_flex().w_full().mt(4).gap(8).items_center()
          .child(div().flex_1())
          .child(button(k, "notes-back", "Back", "ghost", { onClick: (_e, cx) => this.back(cx) }))
          .child(button(k, "copy-note", "Copy excerpt", "primary", { icon: kx("copy"), onClick: (_e, cx) => this.copy(this.detail.text, cx) })),
      ];
    }
    const matches = this.matches();
    let empty = "Select terminal output and choose Add note.";
    if (this.currentItems().length) empty = "No notes match your search.";
    if (!this.scope) empty = "Focus a terminal, then open %note again.";
    if (this.busy) empty = "Loading notes…";
    return [
      inputFrame(k, { focused: this.typing === "search" }).w_full().flex_none()
        .child(glyph("search", k.muted))
        .child(ui.Input.new(this.search).accessibility_label("Search notes").flex_1().min_w(0).h_full()
          .text_size(13).text_color(k.foreground)),
      matches.length ? this.list(k, matches) : div().px(4).py(12).text_color(k.muted).child(empty),
      ...(matches.length ? [ui.h_flex().w_full().gap(14).items_center().flex_wrap()
        .child(keyHint(k, "↑ ↓", "Select"))
        .child(keyHint(k, "↵", this.revealing ? "Finding output…" : "Jump to output"))
        .child(div().flex_1())
        .child(keyHint(k, "Esc", "Close"))] : []),
    ];
  }

  back(cx) {
    this.detail = null;
    this.search.focus();
    this.moveTo(this.at, cx);
  }

  render() {
    const k = look(theme());
    if (this.p.notes === "selection") {
      // Three icon buttons right under the selected text, on the popup's frame.
      const action = (id, name, label, click) => iconButton(k, id, kx(name), { size: 28, label, tooltip: label, onClick: click })
        .border_1().border_color(k.clear).role("button").tab_index(0)
        .focus((el) => el.border_color(k.accent).text_color(k.foreground))
        .on_key_down((event, cx) => {
          if (event.key !== "enter" && event.key !== "space") return;
          cx.stop_propagation();
          click(event, cx);
        });
      return ui.h_flex().id("selection-actions").w_full().p(4).gap(2).items_center().justify_center()
        .child(action("add-note", "pencil", "Add note", () => this.edit()))
        .child(action("copy-selection", "copy", "Copy", (_e, cx) => { this.copy(this.p.text, cx); this.close(); }))
        .child(action("send-to-input", "term", "Send to input", () => this.sendToInput()));
    }
    const edit = this.p.notes === "edit";
    let title = this.scope?.terminalRun || this.showTerminal ? "Terminal notes" : "Session notes";
    if (this.detail) title = "Saved excerpt";
    if (edit) title = "Add note";
    // The dialog's frame paints the popover fill: 20 px inside, 14 between the parts.
    return ui.v_flex().id("terminal-notes").track_focus(this.focus).on_key_down((e, cx) => this.keys(e, cx))
      .w_full().min_h(0).p(20).gap(14).text_size(13).text_color(k.foreground)
      .child(ui.h_flex().w_full().gap(10).flex_none().items_center()
        .child(ui.h_flex().size(28).flex_none().items_center().justify_center().rounded(9)
          .bg(k.accent_text_soft).child(glyph("pin", k.accent_text)))
        .child(div().min_w(0).flex_1().truncate().text_size(15).font_semibold().child(title))
        .when(!edit && !this.detail && !this.busy, (el) =>
          el.child(div().flex_none().text_size(12).text_color(k.muted).child(`${this.currentItems()?.length ?? 0} saved`)))
        .when(!this.detail && Boolean(this.runItems?.length), (el) => el.child(button(k, "notes-switch",
          this.showTerminal ? "Session notes" : "Terminal notes", "ghost", {
            small: true,
            disabled: this.revealing,
            onClick: (_e, cx) => {
              this.showTerminal = !this.showTerminal;
              this.moveTo(0, cx);
            },
          })))
        .child(iconButton(k, "notes-close", CLOSE, { size: 26, label: "Close", onClick: () => this.close() })))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(k.failed_text).child(this.error)))
      .children(edit ? this.editor(k) : this.library(k));
  }
}
