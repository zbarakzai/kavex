# Grok Build Browser reference checklist

Reference build: Windows **3.33.7**, commit `1b891570ede51665b204184a2e0bdb3a5582f4d0`. Use this checklist when comparing Kavex with the **Agents Window** browser. The classic IDE has different controls. **Static** means a shipped handler was traced. **Observed** identifies a specific result from the earlier 3.32.25 classic runtime.

### Static in Agents Window 3.33.7

- **Open and close pages.** In the shared **Apps** strip, click **+ → Browser**. Blank tabs read **Browser**, then take the page title or host. With focus inside the page, Ctrl+T creates a browser directly. Closing the last Apps tab hides the non-fullscreen panel. Closing one of several tabs can select a different app.
- **Navigate and diagnose.** Use the address/search field, Recents, Back/Forward, reload/hard reload, find and page zoom. **More options** offers URL copy, screenshot and separate history, cookie and cache clearing. Right-click inside the page for link, media, editing and inspection actions. Failed loads offer details, copy and **Ask Agent** to prepare a diagnostic draft.
- **Inspect a page.** **Show Console** opens a resizable Chromium DevTools dock. **Inspect Element** targets the clicked point. A scoped agent developer tool provides network inspection. A dedicated Agents console-log or network-request-list tool was not found in the shipped list.
- **Preview devices.** Responsive Design Mode provides device presets, width/height, rotation, Fit and preview zoom. **X-ray** and **Rulers** are responsive inspection controls. Page zoom is remembered separately by host.
- **Design and annotate.** Enter **Annotate** on a loaded page or press Ctrl+Shift+D. Click to pick a DOM element. Shift-click toggles another element. After typing or attaching an image in a fresh element note, a plain click also toggles another element in the same draft. New chips can enter at the caret. Hold Cmd (Ctrl on Windows and Linux) to interact, or drag for a screenshot region. Move, resize or mark up the crop. Eligible text can be edited inline. The CSS inspector filters properties, previews values and supports presets, scrubbing and reset. Verify source-file changes separately.
- **Stage context for chat.** Right-click a populated tab → **Add to Chat** stages a tab chip. Alt-click an element or Ctrl+L in a fresh note editor stages a pick. The idle chat's **Send message** arrow can be enabled by the chip alone. Escape unwinds menus, drawing and note editing before leaving Design Mode.
- **Submit a note.** **Send note** uses the browser's associated agent. An unbound tab can create an agent and open its chat. **Batch edits → Add to stack** files one note with one number, even for several selected elements. Filing describes the selection and attempts a single crop around it. The toolbar counts eligible filed notes. **Send** uses their saved images. A single sent note has no numbered text prefix. A multi-note message has numbered rich rows with the selected element chips. An unavailable bound chat or failed creation can leave the notes queued.
- **Check the actual payload.** A picked element carries identity/path, text, attributes, bounds, six computed styles and optional framework/frame metadata. The producer takes 200 characters of text and 100 attributes; the return path takes up to 512 element descriptions. A region adds an anchor, crop and markup. A menu screenshot is a plain PNG attachment. The agent's accessibility snapshot supplies action references, and its screenshot tool offers viewport, element or full page.
- **Check agent operations and retained state.** Shipped tools cover tabs/navigation, snapshot, click/hover, text/forms, keypress, scrolling, drag, measurement/highlight, dialogs, screenshot and turn control. The web-data partition persists. History policy governs recording and saved view metadata. Known views can restore URL/find/responsive settings; closing a tab can dispose its live DOM.

### Responsive preview and Chromium DevTools in 3.33.7

A fresh browser view starts with device mode off. The first time you enable it, **Responsive** opens at **412 × 915 CSS px, DPR 2, touch enabled, Fit**. The presets below come from the installed Agents Window. A DPR value of 0 leaves Chromium’s device scale factor at its default.

| Device | CSS viewport | DPR | Touch |
| --- | --- | --- | --- |
| Responsive (initial) | 412 × 915 | 2 | Yes |
| iPhone 16e | 390 × 844 | 3 | Yes |
| iPhone 17 | 402 × 874 | 3 | Yes |
| iPhone 17 Pro Max | 440 × 956 | 3 | Yes |
| iPhone Duo (Closed) | 466 × 678 | 3 | Yes |
| iPhone Duo (Open) | 951 × 669 | 3 | Yes |
| Pixel 10 | 412 × 923 | 2.625 | Yes |
| Galaxy S25 Ultra | 384 × 832 | 2.8125 | Yes |
| iPad mini | 744 × 1133 | 2 | Yes |
| iPad Air 11″ | 820 × 1180 | 2 | Yes |
| iPad Pro 13″ | 1032 × 1376 | 2 | Yes |
| Laptop | 1366 × 768 | 0 (no override) | No |
| Desktop | 1920 × 1080 | 0 (no override) | No |

- **Resize and rotate.** Responsive accepts dimensions from 50 to 9999 CSS px and has eight centered resize grips. Named presets display their dimensions. Rotate swaps width and height. Switching named presets preserves rotation relative to the preset’s native dimensions. Returning to Responsive keeps the current dimensions. Touch-enabled presets request five touch points.
- **Fit and clip.** Fit uses the space left for the stage after the dock takes its width. It subtracts 24 CSS px from each available axis, divides by the corresponding device dimension and takes the smaller ratio, capped at `10 / shellZoomFactor`. It rounds down to hundredths with a 0.10 minimum. Fixed zoom offers 50%, 75%, 100%, 125% and 150%. The centered visible frame is capped at the stage size minus 20 px on each axis. Overflow clips while the emulated viewport keeps its requested size. Each frame offset is half the remaining space. Chromium’s emulated screen origin stays at (0, 0).
- **Rulers and X-ray.** The top and left strips occupy 12 CSS px inside the page. Ticks at 5, 50 and 100 px have increasing lengths. Labels start at 100 and repeat every 100 px, vertically on the left. Drag from the top for a horizontal guide or the left for a vertical guide. X-ray outlines page elements in blue, 1 px wide with a −1 px offset. Both controls start off, reapply on document load while active, and reset when device mode closes.
- **Navigate and restore.** Same-view navigation keeps device settings. Turning device mode off clears Chromium’s overrides. Re-enabling it in the same retained view recalls the previous dimensions, preset and zoom. With history enabled, a known view can restore saved responsive settings. Turning the mode off saves an empty responsive state, so the last disabled preset has only an in-memory lifetime.
- **Open and size DevTools.** **Show Console**, F12 and Ctrl+Shift+I toggle Chromium DevTools for that browser tab. **Inspect Element** opens the tools at the clicked coordinates. The right-hand dock starts at a shared saved width, default 500 CSS px. The divider allows a 200 px minimum and reserves 200 px for the page when space permits. Arrow keys resize by 10 px. Opening via keyboard requests focus. Shift+Tab on the divider targets the last control in the page. Switching browser tabs hides the inactive dock while its page is retained. Disposing that view closes its DevTools.
- **Inspect CSS.** The supplied dock screenshot shows Chromium’s **Elements** tab selected, `body` highlighted and **Styles** below. The opener leaves panel selection to Chromium. Annotate’s CSS inspector operates on the picked element and previews its draft edits in the page.

The supplied portrait and landscape images show **Fit 66%** at 412 × 915 and **Fit 53%** at 915 × 412. The dock image shows the same landscape dimensions beside Elements, with a smaller preview. These frames establish three visible states. Focus, persistence and resize behavior above are static findings. See the [local seven-image index](../.scratch/device-review/reference.md).

To verify against the installed build, start with `startup-packages-CQPVqRmL.js` near character 2207018 for presets and 2208558 for Fit, `device-stage-CMJUa9X6.js` near 14520 for frame placement, `startup-shared-vAlHACJW.js` near 1134069 for view state and `devtools-dock-uZ0C71rU.js` near 940 for the divider. Guest ruler drawing and DevTools ownership are in `browser-views.cjs` near 313487 and 330273 respectively. The [bundle inventory](browser-reference-evidence.md) gives the installed paths.

### Visible in the supplied Agents Window images

Image #2 shows **1 Send** while an open draft contains **p**, the words **change the color**, then **main**. Image #3 shows **2 Send**, badge **2** and a fresh **main** prompt. Image #4 shows two image thumbnails above two numbered rows. These frames establish the visible result. Mouse modifiers and provider receipt remain unknown.

### Observed in classic IDE 3.32.25

A disposable local fixture verified open, reload, separate titled editor tabs, previous-tab selection on close, and zero editors after last-close. A failed reload retained the editor as **Browser Tab**. Explicit reload after fixture recovery restored the revised title. No request occurred during one 12-second idle recovery interval. The separate Agents Window started, but its browser was not exercised.

### Classic differences and open questions

The 3.33.7 classic editor ships bookmarks and drag-reordering, area/viewport captures, **Select element** into a composer mention, per-tab console/network getters and **Restart Browser** for one webview. The equivalent Agents restart button, arbitrary drag-to-reparent page editing, automatic writeback to project sources, complete session restoration, and 3.33.7 live agent receipt remain **unverified**.

### Kavex parity for the reported workflow

These Kavex observations are separate from the shipped Grok handlers, the supplied Agents Window images, and the earlier classic IDE run above.

| Workflow | Kavex evidence | Known difference from Grok Build |
| --- | --- | --- |
| Open, switch and close previews | In an earlier Windows run, a disposable server served two distinct pages. Each kept its DOM state and navigation history when switching. Back and Forward worked. Closing one kept the other live. | Kavex has a Browser-only tab strip. Closing the last page leaves a blank tab. |
| Compose a single note | The Windows run showed an outlined fixture button and a compact anchored editor with an inline `button` chip beside **Describe the change**. Typing opened the footer with the send arrow and **Batch edits** off. | Kavex has inline chips in its annotation editor. The Grok CSS inspector and responsive device controls are outside this workflow. |
| Queue several notes | With **Batch edits** on, the first draft showed `button`, **First grouped note**, then another `button` chip in the same editor. Two filed notes showed pins **1** and **2** and a **2 Send** split button. | Kavex's annotation composer preserves chip order. Its Codex TUI does not render the sent notes as Grok's rich chat rows. |
| Deliver text and images to the intended agent | The Windows run delivered one unnumbered note with a **152 × 40** image, then one batch message with two numbered notes. The first batch note grouped two element contexts with a single **305 × 40** crop spanning both buttons. The second had its own **142 × 40** crop. The real local Codex session bound to **Review** (`t2`) recorded both messages. The fixture captured all three PNGs as typed `input_image` items, not just paths in text, and matched them to the Chromium captures. The other terminal, **Studio**, received **zero input bytes**. | The tested Codex TUI displays labels such as `[Image #1]` and text evidence. The supplied Grok image #4 shows thumbnails above rich chip rows. If inline delivery is unavailable, Kavex can send local PNG references to a verified prompt when text delivery is safe. Otherwise **Copy draft** is available. Grok's static handlers also show agent creation for an unbound browser. |
| Native selection on Linux | A Linux build in WSL2 on private Weston/Xwayland opened the fixture, accepted native pointer and keyboard input, entered Design Mode by a toolbar click, and picked the activated button. The resulting **204 × 40** crop matched `#target`. | This was a native selection and capture smoke, not a Linux delivery test. macOS remains unverified. |
| Diagnostics, agent access and restoration | Kavex exposes per-tab Console and Network lists and an agent command interface for the selected visible localhost page. The helper tests cover private cookie/URL restoration and retiring a closed tab. | Kavex restores the selected address on app restart. It does not recreate the whole tab set or the reference DevTools dock. |

The December 3, 2026 Windows run verifies receipt by a real local Codex process using an isolated fixture. It does not establish model interpretation or live Grok delivery. See the local [verified delivery](../.scratch/browser-workflow-qa/runs/kbw-f12b70cfe5/verified-delivery.json), [run result](../.scratch/browser-workflow-qa/runs/kbw-f12b70cfe5/result.json), [single-note editor](../.scratch/browser-workflow-qa/runs/kbw-f12b70cfe5/typed-single.png), [mixed chips and TUI receipt](../.scratch/browser-workflow-qa/runs/kbw-f12b70cfe5/multiple-chips.png), [counted Send](../.scratch/browser-workflow-qa/runs/kbw-f12b70cfe5/counted-send.png), and [Linux smoke results](../.scratch/browser-linux-ui/run-20261203T140305Z-bl-2ggap66r/results.txt).

### Kavex agent message

The person's request comes first, followed immediately by its browser evidence. A single request is unnumbered. In a batch, each numbered request stays with its own elements and screenshot. Each DOM pick gets a block like the [message reference](../.scratch/browser-chrome-review/message.png).

```browser_element
The user selected this node in the browser preview.

tag: p
dom_path: main > p
visible_text: Turn on Design mode and click this heading or a button to attach a note.
bounds_css_px: top=164 left=31 width=449 height=51
```

The screenshot and secondary context go below the note's blocks. A single sentence distinguishes browser evidence from the person's instructions. The short DOM path is for reading. Separate details preserve the page URL, exact selector, and available computed styles and framework source. Missing fields are omitted. Region notes report bounds without claiming a DOM selection, and page-derived values cannot add fences or field lines.

When a note says `Screenshot N is attached`, the number refers to the corresponding PNG input image, including when two notes share an image. Text-only delivery says the image is not attached and directs the recipient to the local PNG. A note with no image says so. Oversized messages or images leave the notes unsent so the person can split the batch.

**Evidence landmarks.** Under the installed `resources/app`, see `molten/dist/renderer/assets/boot-Zukw2xMM.js` (`apps-tab-strip`), `browser-pane-C6Kc9z7a.js` (toolbar, CSS inspector, queue), `device-stage-CMJUa9X6.js` and `startup-shared-vAlHACJW.js` (chat and retention). Native page handlers and the agent tool list are in `molten/dist/electron-main/browser-views.cjs`. Classic handlers are in `out/vs/workbench/workbench.desktop.main.js`. The [detailed inventory](browser-reference-evidence.md) records the module offsets and REA evidence identifiers.
