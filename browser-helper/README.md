# Browser helper

The helper owns Chromium pages for Kavex's Browser panel. It runs only as a
child process, speaks JSON Lines over inherited standard streams, and never
listens on a network port. All protocol traffic uses stdout. Diagnostics go to
stderr. Closing stdin or breaking stdout shuts down the helper and the browser it
owns. No app services are loaded inside the browser. The browser automation
connection is an inherited private pipe, not a listening address.

## Development

- Install the repository's pinned helper dependency with `npm ci`.
- Install its matching Chromium build with `npm run install:browser`.
- Run `npm test`. Tests use their own temporary browser profile and a loopback
  fixture on an ephemeral port. No installed Kavex or browser profile is used.

Run the helper with the bundled Node 24, or a compatible maintained Node release:

```
node browser-helper/main.mjs --profile /absolute/private/profile
```

Packaging can set `PLAYWRIGHT_BROWSERS_PATH` or specify an absolute matching
Chromium binary with `--chromium`. The profile contains its own Chromium user
data and screenshot files. Closing the helper restores the last committed URL
when a known tab is opened again. It does not restore a running DOM.

## Private protocol v1

Each request is one line: `{id, session, method, params}`. Each reply has
`{id, ok: true, result}` or `{id, ok: false, error}`. Events are
`{event, session, data}`. A session is a single tab ID, scoped to this helper's
profile. Page input and dock input each keep their own order. The page can
continue receiving input while its dock is opening. Visibility takes effect
immediately. A helper session can be reopened with the same ID as a fresh
page. The Kavex Browser mod uses a new ID when a person opens a new tab.

| Method | Params | Result |
| --- | --- | --- |
| `state` | none | `{url,title,loading,canBack,canForward,error,inspecting}` |
| `navigate` | `{url}` | Updated state. Schemeless hostnames use HTTPS, loopback uses HTTP. |
| `back`, `forward`, `stop`, `restart`, `close` | none | Updated state, or null after close. Restart recreates that page at its last URL. |
| `reload` | optional `{ignoreCache: true}` | Updated state. `ignoreCache` reloads without the HTTP cache. |
| `history` | none | `{entries:[{url,title}],currentIndex}` |
| `resize` | `{width,height,scale}` | Actual viewport `{width,height}` in CSS pixels. |
| `visibility` | `{visible}` | Null. Only visible tabs stream frames. |
| `adopt` | `{token}` | State of the live page from a `popup` event. Browser UI only. |
| `pointer` | `{kind,x,y,button?,modifiers?,deltaX?,deltaY?}` | Null, or the pick result for an inspection gesture. |
| `key` | `{kind,key,text?,modifiers?}` | Null. Use `down`, `up` or `press`. |
| `text` | `{text}` | Null. Insert composed text into the focused page. |
| `inspect` | `{enabled}` | Updated state. Inspect mode is local to one tab. |
| `pick` | `{x,y}` | `{kind:"pick",element,screenshot}`. Screenshot can be null if capture fails. |
| `screenshot` | optional `{rect:{x,y,width,height}}` | `{path,width,height,mimeType:"image/png"}` |
| `snapshot` | none | `{url,title,text,elements}`, bounded top-level document context. |
| `console`, `network` | none | Bounded array of records for this page. |
| `script` | `{expression, timeout?}` | The expression's value from the page's own world; V8 stops it after `timeout` ms. Kavex sends it only for agent actions, outside the tab's queue. |
| `appearance` | `{scheme:"light"\|"dark"\|"system"}` | `{scheme}`. Emulates `prefers-color-scheme` for this page; `system` clears it. Kept across restart. Browser UI only. |
| `saveDownload` | `{key,path}` | Null. Saves the `download` event's file at `path`, which Kavex picks; no `path` cancels it. Browser UI only. |
| `clearData` | `{data:"site"\|"cache"}` | `{ok:true,openPagesOnly?}`. Clears the whole profile's cookies or HTTP cache. Site storage is cleared per origin, so only for open pages. Browser UI only. |
| `dialog` | `{accept, text?}` | `{ok:true}`. Answers the page's open dialog (`text` for a prompt), outside the tab's queue; fails when none is open. |

Pointer kinds are `move`, `down`, `up`, `click`, and `wheel`. Buttons are
`left`, `middle`, and `right`. Modifiers are `alt`, `control`, `meta`, and
`shift`. Pointer and rectangle coordinates refer to the CSS viewport, not the
desktop. Input is directed only to the requested tab.

Events are `state`, `frame` (`{png,width,height}`), `selection`
(`{kind:"hover"|"pick"|"clear",element?,screenshot?}`), `console`, and
`network`, `popup` (`{token,activate}`), `download`
(`{phase:"start",key,url,name}`, then `{phase:"done"|"failed",key,error?}`;
there is no progress), and `dialog`
(`{kind:"alert"|"confirm"|"prompt"|"beforeunload",message,defaultText,url}`, or
`null` once answered or gone). A dialog waits for `dialog`; a second one while
it waits is dismissed. A visible page can emit a `popup`
after a person's input. The mod claims the new page with `adopt` in a fresh
session. If unclaimed, the helper closes it after five seconds or when its
opener closes. Selection elements include a descriptive selector, tag, text,
attributes, and a `rect` in CSS pixels. The Chromium viewport is intentionally
bounded. Console and network observations do not include headers or bodies.
Regional screenshots are cropped to the viewport and resolve to a file in
the profile's evidence directory. Frames an old page or viewport started
capturing are discarded after close/resize. Late input cannot reopen a
closed page.

A request sent by Kavex on behalf of a local agent includes `localOnly: true`.
It requires an existing loopback tab that is visible or was opened by the
calling Kavex terminal. Subsequent main-document
navigation is restricted to loopback during agent control. Redirects and
history steps to another host are blocked. Returned history, console, and
network entries are likewise scoped to loopback. A manual browser navigation restores ordinary
HTTP(S) browsing.

A shell-originated Browser open uses `navigate` with `localStartup: true`.
It requires a loopback destination. The redirect guard is installed before
navigating. For an open from a Kavex terminal and matching follow-up commands,
the app sets `_ownerOpen: true` so the page can run offscreen. This private
flag never enables frame streaming. External shells require a visible tab. Resize and
visibility can configure an unopened tab without restoring its last address.

## Private DevTools dock

The shipped Browser mod can open Chromium DevTools for the selected live
HTTP(S) tab. `devtoolsOpen` returns `{surfaceId: "<tab>:devtools"}` after the
bundled frontend receives its first document from Chromium. The surface ID is
for rendering and focus, not a session ID. `devtoolsFrame` events and the
`devtoolsResize`, `devtoolsPointer`, `devtoolsKey`, and `devtoolsText` methods
use the owner tab ID. Switching tabs pauses frames and input without closing
the inspector. `devtoolsClose`, owner teardown, or navigation away from an
eligible HTTP(S) page closes the dock.

The frontend runs in a separate Chromium context. Its resources come from the
matching Chromium pack, and Playwright intercepts its WebSocket locally. No
debugging port or generic CDP method is exposed. The bridge attaches to the
owner page, never a sibling tab or the browser itself. Local agent and CLI
commands cannot open or drive the dock and keep their loopback-only scope.

## Platform integration

- The matching runtime is Playwright Core 1.65.2 and Chromium Headless
  Shell revision 1255. Release staging bundles Node and the matching browser
  for Windows x64, Linux x64/arm64 and macOS x64/arm64. The maintained
  upstream target floor is Windows 11 or Server 2019, macOS 14, and supported
  Debian/Ubuntu releases. Linux needs Chromium's system libraries and an
  available Chromium sandbox.
- Check Linux runtime dependencies with
  `node node_modules/playwright-core/cli.js install-deps --dry-run chromium`.
  See [Playwright supported systems](https://playwright.dev/docs/intro#system-requirements).

- Chromium's sandbox is enabled. Device permissions and external protocols
  are not bridged through this helper.
- The Design Mode picker and the `snapshot` method cover the top-level document
  using fixed code in a Chromium isolated world. They do not run caller-supplied
  JavaScript or inject an API into the website. A nested frame is represented
  by its iframe element. Agent actions, their snapshot refs and `evaluate` use
  `script` in the page's own world, so page code can observe them.
- The browser service is not a replacement for an OS browser. OS file dialogs,
  browser extensions and a separate native Chromium window are not provided.
