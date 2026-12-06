// Right-click in the Files panel: a file, a folder, or with `root` the folder shown. Opened as a
// popup by `files`, which holds what was clicked: a row runs files.<id> and the panel does it.
// `from` tells the panel this shut. Everything but Reveal works on a space's machine too.

import { View } from "gpui-kit";
import { v_flex } from "gpui-base";
import { run, props, closeOverlay, theme, window, focused, terminals, setShared } from "herdr";
import { look, kx, menuItem, menuSeparator } from "./look.js";

const REVEAL = { macos: "Reveal in Finder", windows: "Reveal in Explorer" };

function rows({ dir, root, local, html }) {
  const f = focused(), terminal = terminals().find((t) => t.address === f?.terminal), shell = terminal?.program?.shell;
  const line = (list) => list.map((row, i) => (i ? row : { ...row, line: true }));
  return [
    ...(dir
      ? [
          { id: "new", icon: "file", label: "New file" },
          { id: "new_folder", icon: "folder", label: "New folder" },
          ...line([
            ...(terminal ? [{ id: "cd", icon: "term", label: "cd to directory", off: !shell, hint: shell ? "" : "not in a shell" }] : []),
            { id: "tab", icon: "plus", label: "Open in new tab" },
          ]),
        ]
      : [
          ...(html && local ? [{ id: "browser", icon: "globe", label: "Open in Browser" }] : []),
          ...(f?.pane ? [{ id: "pane", icon: "splitr", label: "Open in new pane" }] : []),
          { id: "tab", icon: "plus", label: "Open in new tab" },
        ]),
    ...(local ? [{ id: "reveal", icon: "folder", label: REVEAL[window()?.platform] ?? "Reveal in file manager" }] : []),
    ...(root ? [] : [{ id: "rename", icon: "pencil", label: "Rename" }, { id: "delete", icon: "trash", label: "Delete", danger: true }]),
    ...(terminal ? line([{ id: "attach", icon: "pin", label: "Attach as context" }]) : []),
    ...line([
      { id: "copy", icon: "copy", label: "Copy path" },
      ...(root ? [] : [{ id: "relative", icon: "copy", label: "Copy relative path" }]),
    ]),
  ];
}

export default class FileMenu extends View {
  init(_props, cx) {
    this.at = -1; // the row the arrow keys are on: none until they're used
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  async close() {
    setShared("popup.closed", { from: props()?.from, at: Date.now() });
  }

  choose(row) {
    if (row.off) return;
    closeOverlay(props().overlay);
    run(`files.${row.id}`);
  }

  // A row of the kit's menu, after a separator where a group starts. An off row says why.
  row(row, i, k) {
    const item = menuItem(k, `fm-${row.id}`, { icon: kx(row.icon), label: row.label, hint: row.hint, danger: row.danger, disabled: row.off, selected: i === this.at, onClick: () => this.choose(row) });
    return row.line && i > 0 ? [menuSeparator(k), item] : [item];
  }

  render() {
    const k = look(theme()), list = rows(props() ?? {});
    const step = (by) => {
      for (let i = this.at + by, n = 0; n < list.length; i += by, n++) {
        const at = (i + list.length) % list.length;
        if (!list[at].off) return at;
      }
      return this.at;
    };
    return v_flex().id("file-menu").track_focus(this.handle).w_full().min_h(0).p(6).text_size(13).text_color(k.foreground)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "down") this.at = step(1);
        else if (e.key === "up") this.at = this.at < 0 ? step(0) : step(-1);
        else if (e.key === "enter" && list[this.at]) this.choose(list[this.at]);
        else return;
        cx.notify();
      })
      .children(list.flatMap((row, i) => this.row(row, i, k)));
  }
}
