# Grok Build Browser reference checklist

Reference build: Windows **3.33.7**, commit `1b891570ede51665b204184a2e0bdb3a5582f4d0`. Use this checklist when comparing Kavex with the **Agents Window** browser. The classic IDE has different controls. **Static** means a shipped handler was traced. **Observed** identifies a specific result from the earlier 3.32.25 classic runtime.

### Static in Agents Window 3.33.7

- **Open and close pages.** In the shared **Apps** strip, click **+ → Browser**. Blank tabs read **Browser**, then take the page title or host. With focus inside the page, Ctrl+T creates a browser directly. Closing the last Apps tab hides the non-fullscreen panel. Closing one of several tabs can select a different app.
- **Navigate and diagnose.** Use the address/search field, Recents, Back/Forward, reload/hard reload, find and page zoom. **More options** offers URL copy, screenshot and separate history, cookie and cache clearing. Right-click inside the page for link, media, editing and inspection actions. Failed loads offer details, copy and **Ask Agent** to prepare a diagnostic draft.
- **Inspect a page.** **Show Console** opens a resizable Chromium DevTools dock. **Inspect Element** targets the clicked point. A scoped agent developer tool provides network inspection. A dedicated Agents console-log or network-request-list tool was not found in the shipped list.
- **Preview devices.** Responsive Design Mode provides device presets, width/height, rotation, Fit and preview zoom. **X-ray** and **Rulers** are responsive inspection controls. Page zoom is remembered separately by host.
- **Design and annotate.** Enter **Annotate** on a loaded page or press Ctrl+Shift+D. Hover/click to inspect, Shift-click for multiple elements, hold Space to interact, or drag for a screenshot region. Move, resize or mark up the crop. Eligible text can be edited inline. The CSS inspector filters properties, previews values and supports presets, scrubbing and reset. Verify source-file changes separately.
- **Stage context for chat.** Right-click a populated tab → **Add to Chat** stages a tab chip. Alt-click an element or Ctrl+L in a fresh note editor stages a pick. The idle chat's **Send message** arrow can be enabled by the chip alone. Escape unwinds menus, drawing and note editing before leaving Design Mode.
- **Submit a note.** **Send note** uses the browser's associated agent. An unbound tab can create an agent and open its chat. **Batch edits → Add to stack** keeps eligible notes as pins until the counted **Send** action. An unavailable bound chat or failed creation can leave the notes queued.
- **Check the actual payload.** A picked element carries identity/path, text, attributes, bounds, six computed styles and optional framework/frame metadata. The producer takes 200 characters of text and 100 attributes; the return path takes up to 512 element descriptions. A region adds an anchor, crop and markup. A menu screenshot is a plain PNG attachment. The agent's accessibility snapshot supplies action references, and its screenshot tool offers viewport, element or full page.
- **Check agent operations and retained state.** Shipped tools cover tabs/navigation, snapshot, click/hover, text/forms, keypress, scrolling, drag, measurement/highlight, dialogs, screenshot and turn control. The web-data partition persists. History policy governs recording and saved view metadata. Known views can restore URL/find/responsive settings; closing a tab can dispose its live DOM.

### Observed in classic IDE 3.32.25

A disposable local fixture verified open, reload, separate titled editor tabs, previous-tab selection on close, and zero editors after last-close. A failed reload retained the editor as **Browser Tab**. Explicit reload after fixture recovery restored the revised title. No request occurred during one 12-second idle recovery interval. The separate Agents Window started, but its browser was not exercised.

### Classic differences and open questions

The 3.33.7 classic editor ships bookmarks and drag-reordering, area/viewport captures, **Select element** into a composer mention, per-tab console/network getters and **Restart Browser** for one webview. The equivalent Agents restart button, arbitrary drag-to-reparent page editing, automatic writeback to project sources, complete session restoration, and 3.33.7 live agent receipt remain **unverified**.

### Kavex parity for the reported workflow

| Workflow | Kavex evidence on Windows | Known difference from Grok Build |
| --- | --- | --- |
| Open, switch and close previews | A disposable server served two distinct pages. Each kept its DOM state and navigation history when switching. Back and Forward worked. Closing one kept the other live. | Kavex has a Browser-only tab strip. Closing the last page leaves a blank tab. |
| Select and annotate | A selected fixture button displayed its outline, label and anchored editor. The recipient picker listed two local agents by name. The test selected Studio while Review remained available. | Kavex offers element and region notes. The Grok CSS inspector, responsive device controls and editable rich chat chips are outside the implemented workflow. |
| Send to the intended agent | Independent runs clicked **Send note to Studio** and pressed **Enter** in the editor. Each delivered one note to the Studio terminal recorder. Review received zero bytes and an unrelated queued note was preserved. The message contained the URL, selector, tag, text, attributes, bounds and path to the verified 152 ? 40 selection PNG. | Kavex delivers text and a local file path through the chosen terminal. Grok uses structured chat attachments and can create an agent when a browser is unbound. |
| Diagnostics, agent access and restoration | Kavex exposes per-tab Console and Network lists and an agent command interface for the selected visible localhost page. The helper tests cover private cookie/URL restoration and retiring a closed tab. | Kavex restores the selected address on app restart. It does not recreate the whole tab set or the reference DevTools dock. |

The receiving terminals recorded bytes without executing them. These tests establish which local terminal received the message and which evidence it contained. Model interpretation, live Grok agent delivery and macOS execution remain unverified.

**Evidence landmarks.** Under the installed `resources/app`, see `molten/dist/renderer/assets/boot-Zukw2xMM.js` (`apps-tab-strip`), `browser-pane-C6Kc9z7a.js` (toolbar, CSS inspector, queue), `device-stage-CMJUa9X6.js` and `startup-shared-vAlHACJW.js` (chat and retention). Native page handlers and the agent tool list are in `molten/dist/electron-main/browser-views.cjs`. Classic handlers are in `out/vs/workbench/workbench.desktop.main.js`. The [detailed inventory](browser-reference-evidence.md) records the module offsets and REA evidence identifiers.
