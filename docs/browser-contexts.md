# Browser context ownership

The docked Browser follows `(space ID, selected terminal/agent address)`. Its
tabs, selected tab, drafts, device settings and open/closed panel state belong
to that owner. Switching selects retained pages; it does not navigate them or
start a browser process for every agent. A standalone Browser copy keeps its
original owner across mod reloads.

## Reference investigation, 2026-12-04

The locally installed reference, referred to as Grok Build in the request, is
packaged under Cursor's `resources/app/molten/dist/renderer/assets`. The installed
version inspected was **3.33.17**, distribution
`d5c0e77a0214208f36b56d42e8e787de88d02ea4`. This updates the older reference in
[browser-reference-evidence.md](browser-reference-evidence.md).

REA inventoried all 738 files / 739 nodes in that assets directory. Directory
SHA-256: `a10a68b94ad65c634aa6c6c4b05de9f4608dd33deb35d94539bff49e38d89500`.
Selected files:

| Asset | SHA-256 |
| --- | --- |
| `startup-shared-CHTTkZFH.js` | `588d0ce4565332600ddc55bfe525fb945764a17a4ac86ad483080031efbe8426` |
| `view-DGotQUBI.js` | `5a2fea76e04c4ce88bf259131fd7b760108965ab981381beb51c8496a1173506` |

REA completed semantic analysis of the small view bridge: one source, 253 AST
nodes, no parse failure or truncation. Analysis of the large startup and boot
bundles was partial: the startup worker exhausted its 1024 MiB heap, and the
boot analysis exceeded 524288 alias states. The handlers below were therefore
checked directly in the shipped startup asset. Offsets are approximate character
offsets, specific to this build; these are static observations, not runtime traces.

| Location | Observed behavior |
| --- | --- |
| `sqe`, ~561181; tab creation ~564719 | Browser tabs carry `targetSessionId` and a unique `viewId`. |
| `yw` / `Sw` / `Cw` / `Ew`, ~567633–568197 | Resolve the current session/project owner, look up its layout, enumerate that layout's tabs. |
| `Hw` / `Lqe`, ~572622–573450 | Visibility is owner-specific; an empty non-fullscreen owner panel hides. |
| `BR`, ~1141894 | Retained view records keep opening/listener/close-timer state. |
| `XR` / `ZR` / `QR`, ~1144200–1144500 | Allocate a view ID, insert its owner-bound tab, open the native view with both IDs. |
| `VOt` / `KOt`, ~1144850–1146000 | Reuse a Browser tab only within the requested/current owner's tab set. |
| `$Ot`, ~1147650 | Child windows inherit the opener's `targetSessionId`. |
| Small view bridge | Passes and memoizes `active`, `tabId`, `targetSessionId`, `viewId`. |

Local REA evidence export: `.scratch/browser-context-rea-evidence.json` (seven
records). Inventory evidence ends in `…b945603e`; the completed bridge analysis
is `ev_f6724d4625eba845aab12d31d601ecf536bd68c14c43adbe0ee107db540cb2e5`.
The export contains local artifact details and is not shipped. No reference
source code was copied. No live reference switching-latency comparison was made.

## Kavex implementation

The Browser mod retains a map of owners and their tab objects. Native session IDs
remain unique within the mod copy; background events and popups keep their
originating owner. The Tabs mod remembers Browser visibility per owner while
Files and Changes continue to follow the space. Focused-agent layouts use the
visible agent block; hidden/inactive blocks do not affect ownership.

The CLI passes the calling terminal's `HC_TERMINAL_ID` to the window for
`browser.open` and `kavex browser` operations. The window resolves the owner
before queuing an open for the Browser mod, and refuses a terminal's open while
the person has control of that owner's tab or turned off agent access for its
space. A background request loads the
owner's selected page and records its panel preference without changing the
visible layout. A missing terminal fails the request. A shell outside Kavex
keeps the previous visible-only behavior.

Existing `browserActivate` and surface visibility handling hide inactive pages.
The helper cancels preview capture and streaming when hidden while preserving
the DOM. Returning to a live owner requires no navigation or page-state query.
Steady renders issue no browser requests. Browser processes/profile storage are
shared; cookies are not isolated, and hidden pages can still execute scripts.
Retaining pages costs memory; this change does not introduce hibernation.

The old global URL/tab state is claimed once. Saved notes acquire an owner
without losing evidence. Notes from genuinely closed owners remain recoverable
within the same space, but explicit reassignment is required to send them.
Unavailable terminals whose model panes remain are not treated as closed.
Across app restarts, the last selected URL is remembered per owner; full tab
sets and history retain the previous within-process lifetime.

## Verification

- Browser ownership tests cover spaces, agents, focused-agent layouts, standalone
  remounts, delayed events/popups, legacy migration, offline/closed owners,
  independent restart URLs, and 100 rapid switches without navigate/reload/state
  requests. Another 100 unchanged renders issue no browser requests.
- Existing UI/delivery, panel controls, helper visibility and popup tests check
  draft routing, panel closure, hidden-command rejection and no popup reload.
- Native Windows run `kbw-be68d7b9b1` used a private desktop, app home and core.
  Three owners produced sessions `7-preview`, `7-tab-1`, `7-tab-2`. Twenty switches
  retained the original DOM instance, edited content and history. New owners hid
  Browser; closing one owner's panel stayed local to that owner. Final native
  screenshot was inspected. Cleanup confirmed the owned job empty, no errors.
- That run's command-plus-visibility-query round trips were 187–550 ms (median
  247 ms). These include CLI process startup and polling, **not frame latency**.
  They do not establish performance parity with the reference build.
- `scripts/browser-app-smoke.mjs` extends the macOS CI test with three-owner
  isolation, preserved document identities, request counts and panel visibility.
  This extension was syntax-checked locally; macOS execution belongs to CI.

Windows proof files are under
`.scratch/browser-workflow-qa/runs/kbw-be68d7b9b1/`; the repeatable mod regressions
and macOS smoke coverage are committed with this implementation.

### Follow-up: annotation counts on unrelated tabs

Saved notes from a closed/restarted tab were intentionally recoverable, but the
Send badge and same-URL page markers also counted them as current-tab notes.
The old test only checked that Send had no click handler, missing the visible
disabled button. Regressions now assert the actual button/count is absent and
that another tab at the same URL receives no markers. Recovery remains under
Browser options → Saved notes, with explicit reassignment before sending.

Native Windows run `kbw-fa4dd4ad2f` verified the source's Send count, a blank tab
without Send, restoring the source, closing it without leaking Send to the blank
tab, discovering Saved notes, and retaining both notes. Six screenshot checks
passed in the light theme; the owned app/core cleaned up without errors.
This render test used a saved-note fixture and test-only mod commands in the
actual native app. It did not inject OS input or send to an agent.

### Fresh-build native interaction test

Windows run `kbw-ec7f1486f7` exercised the actual UI through operator-directed
screenshots, pointer clicks and keyboard input on a private Windows desktop.
The generic Computer Use connectors remained unavailable (`native pipe is
unavailable`); the isolated native-window harness supplied input instead.
This run used no seeded notes or test-only Browser commands. The app, home,
core and recipient terminals were disposable; existing user sessions were not
restarted or changed.

The executable was built from `70e299b` as `kavex-browser-qa.exe`, with SHA-256
`1d26d6bf41f4b1df327f1d135bbc46b1fbb3487b371da8492e9b0e945c8a11c0`.
Every Browser and Tabs JavaScript source was checked against both the binary's
embedded bytes and the files installed in the private app home.

Observed in 32 retained screenshots:

- Two annotations created through the page picker and comment editor showed
  Send 2 on Atlas. A new blank tab had no Send button.
- An unfinished Grove comment survived switching to Atlas and back. Queuing it
  showed Send 1 on Grove while Atlas retained Send 2.
- Agent and space switches restored their own tabs and panel visibility.
  Unopened owners hid Browser and opened a fresh blank tab. Returning to the
  original pages preserved their displayed DOM instance IDs.
- Closing Atlas left Grove's count at one. Reopening the same Atlas URL in a
  new tab inherited neither its old Send count nor its Design-mode markers.
- Saved notes retained both closed-tab comments and their PNG evidence.
  Explicit assignment restored Send 2 on the replacement tab.
- Closing Review's Browser did not close Studio's. Switching back left Review's
  Browser closed.

An explicit Send attempt correctly rejected the dummy PTY recorder because it
was not a verified coding agent. All three notes remained, and both recorders
received zero bytes. **Successful delivery to a real coding agent was not
verified by this run.** No latency benchmark or macOS manual test is claimed.
Cleanup confirmed the owned job empty with no errors. Screenshots and the
operator checklist are in `.scratch/browser-workflow-qa/runs/kbw-ec7f1486f7/`.

After integrating the current rendering fix, 171 focused tests passed using
the separate Bun invocations required by the suites' independent `herdr`
mocks: Browser UI/state, ownership/helper, delivery, tab menus and tab columns.

### Consolidated PR #50 verification

Merge `4a004978` retains both PR #50's latest local tip (`4f405922`) and
PR #51's tip (`29ec921`) as parents. Its single conflict keeps the owner check
and the continuation that opens the next annotation. All 2,215 tracked paths
outside the 11-file browser increment match the latest PR #50 tree exactly.
Both original published tips and the latest local PR #50 tip have remote
backup branches dated `20261204`. Separate standards and behavior reviews
reported no findings.

On Windows, 202 focused Bun tests and all 51 browser-helper tests passed.
The added capture/owner-switch regression fails with the old tab-equality
guard and passes with the combined owner check. The macOS smoke test now
waits for the expected session identity during owner changes; document
identity and no-reload assertions remain in place. macOS execution is a
separate CI gate.

Native run `kbw-8b0c8f985c` used a fresh `kavex-pr50-qa.exe` built from
`4a004978`, SHA-256
`d9958e137e3c568e18f252068e45060829bfe5f8872769be19faeeec460e2a1d`.
The embedded and installed Browser/Tabs JavaScript matched the combined
source. Operator-directed pointer clicks, typing and 31 retained screenshots
on a private Windows desktop verified:

- Clicking another element after typing saves the first comment and opens a
  separate editor; clicking another saved pin preserves the current edit.
- A blank tab has no Send badge. Atlas retains Send 2; Grove retains its own
  unfinished draft. Returning to each page preserves its DOM instance.
- Agents and spaces restore their own browser state. An unopened agent hides
  Browser and opens a fresh blank tab; another space has its own blank tab.
- Closing Atlas and reopening its URL inherits no count or Design markers.
  Saved notes retains both comments and PNG evidence; explicit reassignment
  restores Send 2 on the replacement tab.
- Closing Review's Browser leaves Studio's open, and Review stays closed on
  return.

No Send action was performed; both dummy recorders received zero bytes.
Successful delivery to a live coding agent and reference-build latency parity
are not claimed. The owned app/core job emptied with no cleanup errors.
Proof is under `.scratch/browser-workflow-qa/runs/kbw-8b0c8f985c/`.

The first CI attempt could not acquire a macOS runner. Two later macOS runs
passed the native browser ownership smoke but exposed an existing file-watch
test assumption: the first notification batch could contain only the newly
created folder. `src/files.rs` was unchanged from master and original PR #50.
The follow-up changes only its `#[cfg(test)]` helpers to wait through unrelated
batches for the exact file events, with a 10-second failure deadline. Both
original file assertions and the between-waits write remain. Separate reviews
found no weakened assertion or runtime change. The application code remains
identical to the fresh Windows executable tested above.
