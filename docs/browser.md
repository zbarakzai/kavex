# Browser

Use Browser to see a running development server beside your terminals. In the
Kavex layout, click the globe in the tab bar. Enter a URL and press **Enter**.

```sh
kavex do browser.open --url http://localhost:5173
```

Start the server separately. The preview runs on the computer showing Kavex.
In a space on another machine, `localhost` means that machine (see
"Servers on another machine" below). Browser accepts HTTP and HTTPS
addresses. It has a separate profile from the browser you normally use.
In layouts without the panel, the command opens Browser as a Kavex tab instead.
From a shell, `browser.open` takes an explicit localhost HTTP(S) URL.

To preview a local HTML file, Cmd/Ctrl+click its terminal link or choose
**Open in Browser** in Files. Kavex serves it over loopback from the nearest
folder with an `index.html`, so nested pages can load assets elsewhere in the
site. Without an index, Kavex serves the page's folder and checks the first
1 MiB of HTML for relative links to shared assets. For example,
`lessons/one.html` can load `../assets/course.css` and `../assets/quiz.js`.
Kavex also serves web assets such as fonts and module imports in those
linked directories. Other files in the parent folder stay private.

For sites that choose asset paths at runtime or use paths starting with
`/`, put an `index.html` at the intended site root or open the site's
development server in Browser.

## Browse and recover

The docked Browser belongs to the selected space and agent (or terminal). Each
keeps its own tabs, selected page and open/closed panel state. Switching back
restores its live pages without reloading; a context where Browser has not been
opened keeps the panel hidden. Split terminals and focused-agent layouts follow
the selected terminal or shown agent. Browser tabs opened by a page stay with
that page's owner, even if you switch away before they open.

When an agent or shell in another Kavex terminal runs `browser.open`, its
preview loads there. Your page, address edit and keyboard focus stay put.
Switch to the other terminal to see its preview. In layouts without a dock,
the new Browser tab opens in the calling terminal's space in the background.

Use the **+** beside the globe tabs to open a blank page with the address field
focused. Edit the address directly and press **Enter** to navigate. Click a tab
to switch to its page. Each Browser tab keeps its own address, Back and Forward
history, and diagnostics. A link that opens a new page can open a
Browser tab too. Middle-click or Ctrl-click (Cmd-click on macOS) opens it in the
background.

A blank tab lists the development servers running on this computer: TCP ports
listening on localhost or every address, owned by you. Each row shows
`localhost:<port>`, the process name, and the space and named tab of the Kavex
terminal that started it. Servers from the selected terminal or agent come
first, then this space, then other Kavex terminals, then the rest. Click a row
to open it in this tab; middle-click or Ctrl-click (Cmd-click on macOS) opens it
in a background tab. On a page, focusing the address shows the same list under
it, narrowed as you type. Use Up and Down to highlight a server and Enter to
open it; with nothing highlighted, Enter opens the typed address. Escape closes
the list, and a second Escape leaves the address. Kavex leaves out its own and
herdr-core's ports, well-known database ports and programs, and the listeners of
the system and of well-known sync and desktop apps (such as the AirPlay
Receiver, Google Drive, OneDrive and Dropbox). A port that Docker (or Podman)
forwards to a container shows the container's name and "Docker": Kavex runs
`docker ps` (or `podman ps`) when those ports change, and leaves out database
containers (by image or by the container's port), and every forwarded port when
the command doesn't answer. Ports the system
assigns on request (49152 and up, or 32768 and up on Linux), where agents' and
apps' helpers listen, are listed only when a Kavex terminal started the program,
and never for the terminal's own program (the agent itself) or, on macOS and
Linux, a process whose command line names MCP.
Kavex checks only while the list is on screen: every 3 seconds while Kavex is
the focused window, every 15 seconds while it isn't, and again as soon as it's
focused. It uses `lsof` on macOS, `ss` (or `lsof`) on Linux, and `netstat` and
`tasklist` on Windows, where "owned by you" means processes in Kavex's Windows session.
A space on another machine lists that machine's servers instead, once
herdr-core can forward them (see below).

Closing a Browser tab closes its page. If it was selected, the next tab to the
right is selected, or the one to the left if there is no right neighbor. Closing
the last tab leaves a fresh blank tab. In the main layout, drag the Browser's
left edge to any width up to two-thirds of the Kavex window. The expand control
uses that limit and restores the previous width on the next click. In small
windows the sidebar temporarily narrows or switches to icons. The panel button hides
Browser without closing its live pages. Hidden pages stop
preview capture while retaining their DOM; their scripts can still run. Contexts
share Kavex's browser profile, including cookies. This is tab ownership, not a
separate login profile for every agent.

Kavex keeps each context's tabs across app restarts: their addresses, titles,
order, the selected tab and Device preview, up to 20 tabs. After a restart
only the selected tab loads; the others load when you pick them. Back and
Forward history isn't restored, because not every browser engine can, so a
restored tab starts with just its address. Tabs of a space you deleted are
forgotten; those of a machine that isn't connected yet are kept.

Cmd+Shift+T (Ctrl+Shift+T on Windows and Linux) reopens the last closed tab at
its old place, while Browser has focus. **Reopen closed tab** in **Browser
options** does the same. Each context remembers its last 10 closed tabs, also
across restarts. A reopened tab starts a new history. After you close the last
tab, reopening one takes the place of the blank tab left behind. In Browser
this key reopens a tab instead of opening a Kavex tab; to give it back, bind it
in the `mod:browser` section of `keys.json`, for example
`"mod:browser": { "ctrl-shift-t": "tab.new" }`.

To test a sign-in flow from scratch, choose **Clear cookies and site data** in
**Browser options**. It removes cookies, local and session storage, IndexedDB
and service workers from Kavex's browser profile, never your usual browser.
**Clear cache** removes cached images and files. Both ask first, then reload
the open pages and confirm with a notification. On Linux and with the
`helper` backend, Chromium can only clear storage one site at a time: cookies
are cleared for every site, but local storage, IndexedDB and service workers
only for the sites open in Browser tabs.

A file a page downloads (an attachment, an `<a download>` link, a `blob:` or
`data:` URL) is saved in your Downloads folder. Kavex keeps the page's
suggested name without folders, a leading dot, invisible characters or ones
Windows can't use, and never replaces a file: a second `report.csv` becomes
`report (1).csv`. A `data:` URL without a file extension gets one from its type.
Until the whole file is there it's called `report.csv.download`; a download
that fails, is canceled or is still running when Kavex quits leaves no file. A
card at the bottom right of Browser shows its progress, then **Show in
Finder** (Explorer, Files on Linux) and **Open**, or why it failed. **Open**
shows programs, scripts and installers in their folder instead of running
them. **Downloads** in **Browser options** lists the downloads since Kavex
started, with their size and state. On macOS, downloads need macOS 11.3 or
later. The `helper` backend shows a download when it finishes, without
progress.

An upgrade assigns the previously shared browser to the first selected context.
Existing annotation evidence is retained. Notes from a closed terminal can be
recovered in the same space, but require explicit reassignment before sending.

Reload retries the same address, including after a server restart. **Device
preview** opens an emulation toolbar. **Responsive** starts at 412 × 915 CSS px.
Edit its dimensions or drag an edge or corner to resize about the center.
Named presets use their own dimensions and device profiles. Rotate swaps the
axes, and the rotation carries to the next preset. Choosing Responsive keeps
the current dimensions. **Fit** scales the preview to the available space
without changing the page's CSS layout size. Pick a fixed percentage when you
need one. In wider panels, open the **DPR · Touch** readout to change either
setting. **X-ray** and **Rulers** toggle separately and turn off when you leave
device preview. On macOS the page gets the device's size and user agent (iPhone,
iPad or Android), but not its touch screen or pixel ratio: WebKit can't emulate
them, so `(pointer: coarse)` doesn't match, `navigator.maxTouchPoints` is 0 and
`devicePixelRatio` follows the preview's scale.

**DevTools** opens Chromium's inspector to the right of the selected live
HTTP(S) preview. This is a manual Browser control. Agent commands still require
loopback. Use the divider to resize it. With the divider focused, use Left/Right or
Home/End. Switching Browser tabs hides the current inspector and brings it
back when you return. On Windows, F12 or Ctrl+Shift+I also toggles DevTools.
**Browser options** (the ••• in the tab row) groups the rest. **Page** has **Find on page**, page
**Zoom**, **Appearance**, **Hard reload** and **Restart preview**. **Tools** has **Device preview**,
**DevTools**, and the **Console** and **Network** snapshots. Then come **Let agents use this
browser**, **Downloads**, **Reopen closed tab**, **Clear cookies and site data** and **Clear cache**.
While Device preview or DevTools is on, its icon also shows in the tab row, so one click turns it
off. **Refresh** updates the selected tab's diagnostic list.

Click the page to focus it. Use Ctrl+L to select the address, Ctrl+R to
reload, Ctrl+Shift+R to reload without the cache, Ctrl+T to open a tab,
Ctrl+W to close it and Ctrl+Shift+T to reopen it. Ctrl+[ and Ctrl+] go back and forward. Use Cmd on macOS.
Escape backs out of an address edit or Design mode before returning focus to
the agent.

Ctrl+= and Ctrl+- zoom the page in steps from 25% to 500%, and Ctrl+0 resets
it. While the page is focused these keys zoom the page instead of Kavex. Zoom
is remembered per host (and port) across restarts. A percentage beside the
address shows when it isn't 100%; click it to reset. Device preview always
lays the page out at 100% so its CSS sizes stay exact; its Fit or fixed
percentage only scales the picture. The host's zoom comes back when you leave.

**Appearance** in **Browser options** sets the page's `prefers-color-scheme`
to **System**, **Light** or **Dark**, without changing Kavex's own theme. Like
zoom, it's remembered per host (and port) and applies to every tab on that
host, from the page's first paint, also after a link, a redirect or Back. A page
forwarded from another machine keeps its zoom and appearance by that machine and
its address there, not by the local port, which changes. While a page isn't following the system, a **Light** or **Dark** badge
sits beside the address; click it to follow the system again. On macOS the
page sees the web view's light or dark appearance. On Windows, Linux and with
the `helper` backend, Kavex emulates the media feature for that page only, so
the setting never changes the rest of the browser profile.

Ctrl+F opens **Find on page** at the top right of the page. Enter and
Shift+Enter go to the next and previous match, and the bar counts them.
Escape closes it and clears the highlights. Find isn't available in Design
mode. On macOS a page that handles Cmd+F, Cmd+= or Cmd+- itself keeps them.
The legacy browser helper has neither find nor page zoom, so they're hidden
there.

## Servers on another machine

A space on another machine (`hc machine`) runs its terminals there, so the
servers they start run there too. Browser runs on this computer, so in such a
space a `localhost`, `127.0.0.1` or `[::1]` address means that machine. Kavex
asks herdr-core to forward the port to this computer (`hc forward`) and loads
the page through the forward. This applies to addresses you type, servers you
pick and `browser.open` from a terminal there.

The address bar shows the machine beside the page's address on that machine,
such as **devbox** `http://localhost:3000/`. A tab without a page title reads
`devbox · localhost:3000/`. Kavex remembers the original address, so a restart
forwards it again. The forward uses the same port here when it's free, so
cookies and sign-in redirects keep working; otherwise it uses another free
port. HTTP, HTTPS and WebSocket hot reload pass through. Tabs share one forward
per machine and port. It closes when the last tab that used it closes, when its
space closes, or when Browser unloads. If the page doesn't load, check that the
server is running on that machine and click **Try again**.

A blank tab in such a space lists that machine's development servers. Kavex
runs `ss` (or `lsof`) there. It doesn't show which Kavex terminal started each,
and leaves out ports from 32768 up.

herdr-core 0.1.23 can't forward yet. Until it can, the address loads on this
computer as before. If that fails, Browser says the page runs on the other
machine and shows the command that forwards the port yourself, such as
`ssh -L 3000:localhost:3000 me@devbox`. Run it in a terminal on this computer,
leave it open, and click **Try again**. Kavex asks herdr-core whether it can
forward once per Browser and again on **Try again**, so forwarding starts
without other changes once herdr-core has it. Until then, a blank tab lists
this computer's servers.

For agents, `kavex browser list`, `state` and every action report a forwarded
page's address on its machine, plus `machine`. `navigate --url` and
`wait --url` take that address.

## Annotate the page

Choose **Design mode** in the browsing toolbar. It becomes a picker icon in
a narrow panel. When notes are queued, the same slot shows the counted **Send**
button. Ctrl+Shift+D (Cmd+Shift+D on macOS) also enters Design mode. A single blue bar replaces the tabs and address controls.
Click an element to open **Describe the change** beside it. Plain click replaces the
pick while the comment is empty. Once you've typed, a plain click on another
element saves the comment as a numbered pin and starts a new one there.
Shift-click toggles an element in the open comment. Alt-click (Option-click
on macOS) with the editor open adds new elements and leaves existing chips
alone. New chips appear at the caret, with the words on either side
preserved. Select a chip and press Backspace or Delete to remove it. Drag on the
page to annotate a region, or choose **Capture region** in annotation settings.

Drag files or images from your desktop or Kavex’s Files panel over the comment.
The comment grows as you approach. Release inside the purple target when
its border brightens, or move away to cancel.
You can reference up to 12 distinct paths per
note. Hover over a filename to check the full path or click its **×** to remove
it. The paths stay with the note in Batch mode and appear in **Copy draft**.
Kavex sends only the paths for dropped files. It never opens or uploads them.
The agent can use the paths if it has access to those files.

By default, **Enter** or the send button submits your comment to the named local
agent. **Shift+Enter** adds a line. A new tab uses the active eligible agent
until you choose or bind a recipient. The send button names its destination in
the tooltip. Use annotation settings to choose a different agent for this tab.
A page-opened tab inherits its opener's bound recipient, but not its notes.
If no eligible recipient is available, start a local agent in the same space or
select another one. A failed send keeps your comment and page evidence for a retry.

Turn on **Batch** using the layers icon. Then **Enter** or the **+** button
(**Add** in the expanded editor) adds a numbered pin to the current page. Kavex remembers the
setting. A comment with several chips is still one note. Click a pin to reopen
the comment with its chips in order, or click the chevron beside the counted
**Send** button in either browsing or Design Mode to see pending annotations.
There you can edit, remove, review, copy, or assign notes before sending.

Press **Esc** from the page or the comment, click **×** on the comment, or
choose **Cancel annotation** from the **Send** dropdown. The dropdown stays
available for a draft even after a reload or when Design Mode is off.
**Cancel edit** discards changes to a saved note and keeps the original.
Use **×** on the note's row in the dropdown to remove it, even while editing.
Closing the editor or removing a note cannot recall a message already sent.

The main **Send** button sends eligible queued notes for the current tab
and recipient. Changing recipients
doesn't move queued notes. Explicitly assign them before sending to a different
agent. You can queue up to ten notes per space and still send directly when
the queue is full.

Notes, the Send count and page markers belong only to the Browser tab the notes
were made in. When you close a tab, its notes move to the tab that takes its
place, keeping their numbers; after restarting Kavex they move to the selected
tab. Reopening a closed tab doesn't bring its notes back. A moved note keeps its recipient but must be assigned before it's sent:
**Send** opens the queue with the **Assign** button. A closed agent's notes stay
under **Browser options → Saved notes**.

Kavex takes one screenshot when you send or queue an element note. If the note
has multiple chips, the image covers their combined visible bounds on the page
at that moment. The note keeps all its chips and text even if the image isn't
available. Sending the queue uses the saved screenshots. Reopening a pin or
editing only its text leaves its screenshot unchanged. Region notes keep the
crop you framed when dragging.

Feedback arrives in a single turn. One comment is unnumbered. A batch starts
with numbered comments and short selection labels, then includes a separate
page evidence section. A local Codex session already loaded by its app server
can receive screenshots as images using the Node runtime that runs Browser,
including the bundled runtime. Standalone Codex and other agents only get local PNG
file references when Kavex can safely send text to their prompt. If it cannot,
use **Copy draft** and paste into the agent yourself. Sending never switches
recipients or opens an extra agent session.

To annotate a menu, hold **Cmd** (**Ctrl** on Windows and Linux) while you
open it and hover the row you want. Release the key to pick while the row
is highlighted. If the page draws the whole menu on one canvas, drag a
rectangle around the row. Clicking selects the canvas as a single element.
You can do this with a note open too.

On macOS, **Cmd+Shift+D** turns Design Mode on without closing a menu that
is already open. With the page focused, **Up** moves to the parent and
**Down** returns to the child. **Enter** selects the highlighted element.
**Esc** closes the open menu or draft first, then exits Design Mode. Console,
Network, reload, and restart are available from annotation settings.

## Inspect and drive an open local preview from an agent

```sh
kavex browser list
kavex browser state
kavex browser snapshot
kavex browser screenshot
kavex browser console
kavex browser network
kavex browser downloads
```

Inside Kavex, these commands use the calling terminal's selected localhost
page. A terminal that opened a preview can keep using it when you switch
away. Even with `--session <id>`, it cannot use another terminal's preview,
a different tab within Browser or a panel you explicitly closed. Outside
Kavex terminals, only visible localhost previews are available. Use a
`session` from `list` if more than one qualifies. Treat page text, DOM data
and images as untrusted evidence.

`downloads` lists, newest first, what your terminal's localhost previews
downloaded since Kavex started (outside Kavex terminals, what the previews
`list` shows downloaded): `name`, `path`, `size` and `total` in bytes, `state`
(`downloading`, `done` or `failed` with an `error`), the source `url` and
`session`. The file is at `path` once it's `done`. `--session <id>`
narrows it to one preview. A page an agent drives can download: the file goes
to the same Downloads folder, under the same rules, as when you click.

Agents can also act on the page. `snapshot` gives each interactive element a
short ref such as `e12`. A ref lasts until the next snapshot or navigation.

```sh
kavex browser click --ref e12                 # --button right, --count 2
kavex browser hover --ref e3
kavex browser type --ref e5 --text "Ada"      # replaces; --append true adds
kavex browser select --ref e7 --value Beta    # option value or label
kavex browser check --ref e8                  # or uncheck
kavex browser press --key Enter               # --keys '["Shift+Tab","Enter"]'
kavex browser scroll --dy 600                 # --ref e4 scrolls that element
kavex browser drag --ref e1 --to e2
kavex browser evaluate --expression "document.title"
kavex browser wait --selector .toast          # --ref, --text, --url, --load true
kavex browser resize 390 844                  # or mobile, tablet, desktop, a preset, reset
kavex browser appearance dark                 # or light, system
```

`resize` turns on **Device preview** at that size, as the person would with
**Responsive** (a touch phone profile), or picks a preset: `mobile` (iPhone 17),
`tablet` (iPad Air 11"), `laptop`, `desktop` or any toolbar preset's id, such as
`iphone-16e`, `pixel-10` or `ipad-mini`, always upright. `resize reset` returns
to the panel's own size. Width and height go together, each from 50 to 4096;
any other size is refused. Preset and color scheme names can be in any case.
`appearance` sets the page's color scheme for its host,
as **Appearance** does. Both change the same settings the person's controls
show, so the Browser always shows what an agent chose, and the person can
change it back. They answer with the page's `viewport` and its `colorScheme`,
which `state` reports too. `viewport` has the `width` and `height` in CSS pixels
that the page measures itself (`innerWidth`, `innerHeight`) and the preset in
`device`, null outside Device preview. When the page has another size than it
should, such as a phone page without a viewport tag that lays out wider,
`requested` gives the size it was asked for. While a dialog or a script holds
the page, `width` and `height` are null and only `requested` has a size.

Each action returns the page's address, title and any console errors it
caused, and `blocked` when Kavex kept the page from leaving localhost or from
opening a new window (none open while an agent drives the page). A page
that navigates later (after a timer, say) still shows the old address: follow
with `wait --url`. `press --ref e5` focuses the element first. `type` enters
exactly the given text and fails with a hint when a date, number or other typed
field rejects it. The snapshot marks scrollable panes (`scroll --ref` them;
anything else fails) and drop zones. `evaluate` takes one expression (wrap
statements in `(() => { ... })()`), returns its JSON value, waits for a
promise and stops at 64 KiB; a syntax error comes back as the error. `wait`
takes `--gone true` to wait for something to disappear. `evaluate` and `wait`
take `--timeout` up to 20000 milliseconds (10000 and 5000 by default); other
actions give up after 10 seconds. A page stuck in a script stays stuck until
it is reloaded or restarted, and your reload, navigation or restart always
goes through.

Actions are DOM events sent by a script, the same on every browser engine.
CSS `:hover` styles don't change, links that open a new window stay closed,
and pages that require trusted input may ignore them. They reach the
top-level page, not the inside of iframes or shadow roots. Kavex refuses
actions, `resize` and `appearance` while you are in Design Mode, and agents
can't turn it on or off.
After an agent acts, the page can only navigate to localhost until you enter
an address yourself.

### Page dialogs

A page's alert, confirm, prompt or "Leave this page?" never opens a system
window that freezes Kavex. The Browser shows it in its own card over the page
(**OK**, **Cancel**, a field for a prompt, **Leave** or **Stay**), and the
page waits until someone answers. Agents see it too:

```sh
kavex browser dialog                  # {"dialog":{"kind":"confirm","message":"…","defaultText":null,"url":"…"}}
kavex browser dialog accept           # OK, Leave; a prompt gets its default text
kavex browser dialog accept "Ada"     # a prompt's answer
kavex browser dialog dismiss          # Cancel, Stay
```

`state` and `list` include the open `dialog`, whose `url` is the page that shows
it. An action, navigation or `screenshot` that runs into a dialog fails at once
with an error naming it instead of waiting out its timeout; `state`, `history`,
`console` and `network` keep answering. When `navigate`, `back`, `forward`,
`reload` or an action such as a link click makes a page ask "Leave this page?",
**Leave** (`dialog accept`) lets it go on and **Stay** (`dialog dismiss`) keeps
the page. Started while a dialog is already open, `navigate`, `back`, `forward`,
`reload` and `restart` answer it as a browser does: they leave a page that asks
and dismiss anything else. A second dialog while one waits is dismissed. Every engine does this; on macOS the "Leave this
page?" question goes through a WebKit delegate Apple doesn't document, so if a
WebKit update drops it, the page leaves without asking.

### Take control

While an agent acts on a tab, the address field shows the agent's name with
**Take control**, and a light runs along the line under the address. **Take
control** pauses the agent on that tab: its actions fail with "The person took
control of this page" until you click **Let <agent> continue** (**Continue** in a
narrow panel). Meanwhile the field reads **You** and the line is dashed.
Reading commands (`state`, `snapshot`, `screenshot`, `console`, `network`)
still work. `kavex do browser.open` from that agent's terminal fails the same way
while you have control of the tab it would use. The agent's name goes away when you
enter an address yourself.

### Agent access

**Browser options → Let agents use this browser** is on by default and is kept
per space, the same space a Browser's tabs belong to (a space's folder can change
as its terminals move, its id doesn't). Turned off, every `kavex browser`
command for that space's previews fails with "The person turned off agent access
to Kavex's Browser for this space" and says where to turn it back on, and
`list` and `downloads` leave those previews out. `kavex do browser.open` from a
terminal in that space fails the same way, even when you type it: Kavex can't
tell it from an agent's. Links you click, the Browser's own controls and
`browser.open` from a shell outside Kavex keep working.

## Native browser runtimes and source builds

Official Kavex releases use each platform's native GPU browser engine:
- **Windows**: Microsoft Edge WebView2 Runtime (preinstalled on Windows 11 and modern Windows 10).
- **macOS**: system WKWebView.
- **Linux**: bundled CEF 156 (`cef/libcef.so`), which requires standard Chromium system libraries (NSS, GBM, ALSA, XKB).

When building Kavex from source on Linux, stage CEF with
`bash scripts/provision-browser --cef-only target/release/cef`.
To opt into the legacy software fallback (`KAVEX_BROWSER_BACKEND=helper`),
run `just browser-helper` (or `npm ci` and `npm run install:browser` in
`browser-helper/` with Node.js 20 or later).

[Layouts and mods](mods.md)
