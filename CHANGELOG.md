# Kavex changelog

## [0.9.9] - 2026-12-15

### New

- Drop files from your desktop or the Files panel onto a Browser annotation to share up to 12 paths with your agent. Kavex sends the paths and leaves the files on disk. (#88)
- Drag the docked Browser up to two-thirds of the window width. Expand uses the same limit, and Restore returns to your previous width. (#85)

### Fixed

- Agent previews open in the terminal's own space and tab without taking focus or replacing the page you're using. (#89)
- Local HTML previews can load shared stylesheets, scripts and images through relative links even when the site has no index.html. (#84)
- Browser menus respond to quick pointer movements, and Linux dropdowns stay visible after scrolling. (#86)
- Canvas apps receive drags, trackpad gestures and keyboard shortcuts while the page has focus. (#86)
- In Design Mode, pins and region screenshots follow the page as you scroll inside it. (#86)
- Long comments wrap above the annotation buttons, even in narrow or zoomed previews. (#87)

## [0.9.8] - 2026-12-13

### New

- Agents, terminal tabs and the Tabs column now show the same conversation title. Clear a custom name to follow the conversation again. (#81)
- Drag agents within a space or drag a space heading to reorder the Agents list. Kavex remembers the order and leaves your terminal tabs in place. (#81)
- Right-click an agent to rename or color its tab. Nested workers can have their own names and colors. (#81)
- With Save sessions on, Recovery can resume interrupted agents in their original spaces and tabs. Choose Automatic for eligible sessions or use Resume all for open tabs. (#82)
- For agents that cannot report their session automatically, Recovery can now offer Paste ID or Paste path for manual resume. (#82)

### Fixed

- Recovery remembers where each saved session belongs after an unexpected shutdown. Codex launches from the agent menu now work with the approved Kavex hook. (#82)
- Browser annotations identify the exact local preview so your agent can find the right tab even when several tabs show the same URL. (#80)
- You can cancel a Browser annotation after reloading or switching Design Mode. Canceling an edit keeps the saved note. (#81)

## [0.9.7] - 2026-12-12

### New

- In Browser Design Mode, hold Cmd on macOS or Ctrl on Windows and Linux to click through to the page. Release the key to annotate inside an open menu. (#75)
- Kavex no longer sends app usage reports or collects feedback. The Privacy page and Send feedback button are gone. (#76)
- Notifications now show up to three at a time. Hover to keep one open, scroll long messages, or use the top-right close button to dismiss it without running its action. (#77)
- The Agents panel now estimates API costs for GPT-6.3 Astra sessions. (#79)

### Fixed

- On macOS, Browser passes trackpad gestures and keyboard shortcuts to web pages, including canvas apps that handle their own zoom. (#75)
- The first Settings menu item lines up with the page title. (#76)
- Terminal highlights follow selected text as you scroll, and Copy keeps the entire selection even when part of it moves offscreen. (#78)

## [0.9.6] - 2026-12-11

### Fixed

- Browser notes reach Claude Code while it waits at its prompt with background tasks still running. (#74)
- Long send errors wrap in Browser's comment box so the whole message stays readable. (#74)

## [0.9.5] - 2026-12-11

### Fixed

- Nested local HTML pages in Browser can load shared stylesheets and scripts from their site. (#71)
- On Windows, Browser no longer briefly shows the desktop through the Kavex window. (#71)
- Browser notes reach local agents at a ready prompt, including after a run finishes or a session is resumed, and work with supported custom agents. (#72)
- Long errors when sending Browser notes are no longer cut off. (#72)
- On macOS, you can type in the terminal immediately after hiding Browser, and hidden Browser tabs no longer steal keyboard input. (#72)
- On macOS, Kavex shortcuts work while the Browser page has focus. (#72)
- On macOS, certain clicks and scroll gestures in Browser no longer crash Kavex. (#72)

## [0.9.4] - 2026-12-07

### New

- **Send to input.** Select text in a terminal and choose **Send to input** to paste it, in quotes, into that terminal's input. Your clipboard stays as it was. (#69)

### Fixed

- The Changes panel and its file tree open over 10x faster. (#68)
- An agent's logo shows its spinning ring only while the agent is working, so idle, done and waiting agents show a clean logo. (#69)
- Scrollbars are slim, rounded and quiet until you point at them, and look the same on Windows, macOS and Linux. (#69)
- Long file names in Changes no longer run into the line counts and buttons when the panel is narrow. (#69)
- Peeking at a sub-agent opens one clean rounded window instead of a box inside a box. (#69)
- Codex's input box and messages are readable on the light theme, also for Codex started by another agent. (#69)
- In the collapsed sidebar, the shown space and agent are highlighted in a shade of the sidebar instead of solid white or black, and every agent sits in the same round badge with its working ring around it. (#69)
- Antigravity on Windows names its sessions reliably, also on a busy machine, and context percents show as whole numbers. (#69)

## [0.9.3] - 2026-12-06

### New

- **Open links and HTML files in Browser.** Cmd/Ctrl+click an HTTP(S) link or a local `.html` file in a terminal, or right-click an `.html` file in Files and choose **Open in Browser**. Local pages keep their images, scripts and Design mode. (#64)
- Browser tabs show a spinner while a page loads, including tabs in the background. (#64)
- When Browser's engine is missing, Browser shows what is missing, the steps to fix it with commands to copy, and **Try again**. (#60)

### Fixed

- Updates on Windows no longer fail because Kavex's folder is in use, and a failed update shows the real reason instead of "no update is ready yet". (#60)
- Downloads are much smaller: about 85% on Windows and macOS, about half on Linux. (#60)
- After a crash, **Resume all** brings back the right Claude Code chat after `/clear` or an in-app `/resume`, and reopens each session in its own tab instead of the active space. A session whose tab was closed reads **Tab closed**, not **Resume failed**. (#61)
- Scrolling back in an agent's terminal keeps its input visible, so you can type while reading earlier output. Enter returns to the latest output. (#62)
- On macOS, Browser loads HTTP pages and self-signed `https://localhost` without hanging, Stop works at once, and Back, Forward and **Try again** work. (#64)
- Select all and the usual macOS text editing shortcuts work inside Browser pages. (#64)
- The send menu for queued Browser comments closes after you send or remove the last one, and the comment box grows to fit longer notes. (#64)
- The ram's horns in the sidebar, Welcome, What's New and the setup window follow your accent color. (#63, #66)
- Codex's submitted messages have rounded corners again in light and dark mode. (#63)
- Agent logos in the New menu are the same size as its other icons. (#65)

## [0.9.2] - 2026-12-06

### New

- **Native GPU Browser on every platform.** Browser now renders natively with Edge WebView2 on Windows, Apple WebKit on macOS, and Chromium Embedded Framework on Linux for smooth 60/120 Hz scrolling, crisp HiDPI text, and native input and clipboard shortcuts. (#57)

### Fixed

- View, mod and updater errors appear as dismissible bottom-right toasts below the title bar, keeping your last working view and window controls usable. (#56)
- Sending a Browser annotation as the first message to Codex submits immediately without stalling or reporting a false delivery error. (#57)
- Resizing the Changes panel no longer flickers or jumps back to 680 px, and Browser, Changes and Files can now expand up to 1,200 px wide. (#58)

## [0.9.1] - 2026-12-05

### Fixed

- Kavex starts faster and uses less CPU when terminals, mods and Browser are idle. (#53)
- Submitted agent messages keep their secondary background and stay readable in both themes. Codex messages and input have rounded corners on macOS, and Antigravity input follows the Kavex theme. (#54)
- Changes and Files menus have rounded corners and a visible shadow. In light mode, menus stand out against their panel. The Agents panel keeps one control for sorting and grouping. (#54)
- The system monitor shows CPU and memory history dots on Windows. (#54)

## [0.9.0] - 2026-12-04

### New

- **Browser beside your agents.** Click the globe in the tab bar to open a running development server, or run `kavex do browser.open --url http://localhost:5173`. Each space and agent keeps its own Browser tabs, with Back and Forward, device previews and Chromium DevTools docked beside the page. (#49, #50)
- **Send design comments to your agent.** In Browser, choose **Design mode** (Ctrl+Shift+D, Cmd+Shift+D on macOS), click an element or drag over a region, write what should change, and send it to your agent with the page's details and a screenshot. Turn on **Batch** to collect several comments into one message. Each tab keeps its own comments. (#49, #50)
- **A new look, in light and dark.** Every panel, Settings and the welcome page are redrawn, with Figtree as the interface font. Kavex's own theme follows your appearance setting (system, light or dark) and replaces the other themes. Colors you set yourself still apply; theme files you edited stay in your themes folder but are no longer used. (#50)
- **One input bar for every agent.** Codex, Claude Code, Antigravity and any agent that draws its input the same way show it as one rounded bar in the theme's colors. (#50)

### Fixed

- Claude Opus 4.8 in fast mode reads "no price" instead of an estimate: Anthropic's pricing page no longer lists a fast-mode price for it. (#52)

## [0.8.1] - 2026-12-01

### Fixed

- Recovery stays inside Settings, with simpler controls, less text, and a close button. Escape closes Settings, and reopening it no longer dismisses the new page. (#47)
- Recovery stops polling and no longer needs a Refresh button. Saving sessions responds immediately, reuses verified setup, and avoids repeated status checks when toggled. (#47)

## [0.8.0] - 2026-12-01

### New

- **Resume saved agent sessions.** Open **Settings → Session recovery** to resume saved Claude Code, Codex and Antigravity sessions in new tabs, individually or with **Resume all**. (#44)

### Fixed

- The Windows System monitor opens and refreshes faster, using native CPU and memory counters for the system and each agent, and keeps recent readings when reopened. A faster fallback is available if native counters fail. (#43, #45)
- Changes keeps refreshing when a terminal's working folder is moved or deleted. (#42)
- Changes now shows files and staged counts without the commit field, button or shortcut; commit from your terminal or agent. (#42)
- GPT-5.6 Sol cost estimates use the current prices after its promotional rates expired. (#46)

## [0.7.0] - 2026-11-25

### New

- **Session context for Antigravity CLI.** An Antigravity (`agy`) row in the Agents list shows its model, how full its context is, its token totals and API cost, and notes follow its conversation. Kavex connects through agy's title command, which needs Node.js 18+ or Bun on that machine, and your own title command keeps working. If setup can't finish, the agent's dropdown says why. (#40)
- **Notes in the footer.** When the terminal you're looking at has saved notes, **Notes** appears in the footer and opens them. (#35)
- **Select terminal text with a plain drag.** Dragging selects terminal output without Shift, even in programs that use the mouse, and offers **Add note** and **Copy**. Hold Alt to drag inside the program instead. (#35)
- **New folder in Files.** Right-click a folder or the tree's background and choose **New folder**. A name such as `docs/drafts` creates the folders inside each other. (#39)
- **Agent logos in an empty Agents list.** With no agents running, the sidebar shows the Claude Code, Codex and OpenCode logos and "No agents yet". (#37)
- **Kavex 98 is retired.** It's no longer in Looks. If you used it, Kavex switches to Kavex/Paper and the main layout, and files you edited yourself stay. (#38)

### Fixed

- The System monitor opens faster on macOS: memory shows at once, and CPU readings within a second. (#36)
- Every agent row in the System monitor can be scrolled into view. (#33)
- On Windows, Pi's session reporting never runs a program named `hc` from your project folder. (#40)
- The Skills **Add** menu uses the same outline icons as the rest of Kavex. (#34)

## [0.6.0] - 2026-11-23

### New

- **More accounts in Usage.** Open **Usage** below the workspace to see your provider limits, reset times, and history for the active machine. Choose percentages used or left and manage provider access under **Accounts**. (#24)
- **See what is using your computer.** Click **System** to see live CPU and memory readings for this computer, Kavex, and local agent sessions. (#27)
- **Keep your computer awake.** Click **Keep awake** to prevent idle sleep while Kavex is open or only while local agents are working. The dot shows when Kavex is keeping the computer awake. (#28)
- **File and folder icons.** Files and Changes use the Symbols icon set to distinguish languages, file types, and common folders. (#25)

### Fixed

- Usage refreshes while Kavex is active and after known resets. A provider that fails to refresh no longer holds up the other readings. (#24)
- The sidebar snaps to an icon rail when narrowed, and the default workspace keeps tabs above terminals. (#24)
- Toolbar and collapsed-sidebar tooltips stay clear of the controls they describe. (#26)
- Selected toolbar and menu controls use outline icons, and the footer uses evenly spaced labels for System, Usage, and Keep awake. (#29)

## [0.5.0] - 2026-11-22

### New

- **GitHub releases and easier upgrades.** Installing Kavex brings over your settings and spaces, and your running terminals stay connected. (#15)
- **Bookmark terminal output.** Select text and choose **Add note** to save it with an optional comment. Run `%note` from the command palette to search, copy, or jump back to saved output. Notes follow supported agent sessions when you resume them. (#19)
- **Pick up a recent project.** Click the open-folder button beside **+** in Spaces to return to a project that’s already open or reopen one you closed. (#20)
- **Manage skills in one place.** Open **More actions → Customize → Skills** to install from the catalog, a GitHub link, or a local folder. Kavex shares the skill with your local agents and lets you know when an update is available. (#13)
- **A simpler sidebar footer.** Settings stays one click away. Usage limits, Add machine, and Customize are grouped under **More actions**, with a dot when something needs your attention. (#21)
- **Open work in the background.** Agents can create tabs and spaces while your current terminal keeps keyboard focus. (#14)

### Fixed

- **One row per agent.** A sub-agent you keep open appears only once in the Agents list, with its own workers nested beneath it. (#18)
- **A faster + menu.** Previously discovered agents appear right away while Kavex refreshes the list in the background. Number shortcuts stay stable while the menu is open. (#22)
- **A better fit for narrow sidebars.** Agent rows adapt as you resize the sidebar, keeping the most useful details visible. (#14)
- **Less work for hidden terminals.** The window stops processing live output from terminals you can’t see, while the terminals keep running. (#17)

## [0.4.1] - 2026-11-05

### Fixed
- The app on Windows is faster and lighter. It starts quicker, the window keeps drawing while a new terminal opens, Settings opens without a stall, and an idle or minimized window no longer redraws all the time. (#10)
- Keys you type into a new terminal before it's ready are no longer lost. (#10)
- Ctrl-click opens Windows paths shown in a terminal, and Ctrl-click on a program shows it in Explorer instead of running it. (#11)
- Agents show context and cost for Claude Code sessions that use another config folder, such as one set by `CLAUDE_CONFIG_DIR` for a second account. (#11)
- On Windows, usage limits show Claude Code's reset times and Codex's limits. (#11)
- On Windows, the window buttons always sit at the right end of the tab bar, and close turns red on hover. (#11)
- The scrollbar in Spaces and Agents no longer covers the right end of the rows. (#11)

## [0.4.0] - 2026-11-01

### New
- **A new design.** A new default dark theme, a redrawn sidebar, tab bar and panels, and Geist Mono 13 as the terminal font. Your own theme and font settings stay. The status bar is gone. (#3)
- **Colors you pick.** Colors come in blue, violet and teal. Pick one for a tab, or with tabs on the right for a group to fill the tabs in it, and pick none to clear it. Tabs stay clear until you do, and colors set on folders are kept but no longer shown. (#3)
- **Tabs on the right.** Move your tabs into a column beside your terminals, with the switch in the tab bar or in Settings > Look. Loose tabs come first, then each group. Drag a tab to reorder it or move it into a group, and the rows slide apart to make room. (#3)
- **Grouping does what you pick.** A new group waits until you press Create group, so choosing its name and color moves nothing. With tabs on the right, folding slides a group shut, a new group comes first among your groups, tabs leaving a group land at the end of your loose tabs, and the next-tab keys go top to bottom. (#3)
- **The Tabs column from the keyboard.** With tabs on the right, `cmd-shift-r` (`ctrl-shift-r`) moves the keyboard onto the column: arrows move, Enter opens a tab or folds a group, Esc goes back to the terminal. On a new install it just works. An existing `keys.json` needs `"cmd-shift-r": "tabs-column.focus"` (`"ctrl-shift-r"` on Linux and Windows) added under `layout:main`. (#3)
- **Files uses the Changes tree.** The Files panel now has the same tree as Changes, with file types, folds and single-folder paths on one line. (#3)
- **Right-click in Files.** Create, rename and delete files, cd or open a tab there, reveal them, attach them to an agent, or copy their path. Deleting always asks. On your computer it goes to the Trash, and on another machine it's gone for good. (#3)
- **Switch branch from Changes.** The branch pill shows your branch and switches it, and refuses to overwrite uncommitted work. (#3)
- **Settings in the new design.** Settings now matches the rest of the app, and Settings > Look has switches to turn the Files and Changes panels off or on. (#3)
- **Softer menus and dialogs.** Every menu, dropdown and dialog has the same rounded corners and fades in smoothly as it opens. (#3)
- **A new logo.** The ram is now the app icon, and it sits beside the name at the top of the sidebar. (#3)
- **New interface icons.** One matching set across the app. Personal mods can load them from `mods/workspace-chrome/icons/`. The old icon paths still work in this release and will be removed in the next one, and so will the status bar's mod, kept for layouts you cloned. (#3)
- **Language logos in the file trees.** Files and Changes show each file's real logo, such as React, Python or Rust, in your theme's color. (#3)
- **Context on every agent.** Each Claude Code, Codex and Pi row in Agents, and its tab in the Tabs column, shows how full its session's context is, orange from 90%. (#8)
- **A dropdown on the agent's logo.** Click an agent's logo to see its model, a context bar, its API cost and its token counts. On a subscription, API cost is what the session would cost on the API, not what you paid. The chevron still folds sub-agents. (#8)
- **Codex session tracking.** The app adds a small hook to `~/.codex/hooks.json` to tell agents apart and keeps your own hooks. Run `/hooks` in Codex once, approve the app’s hook, and restart Codex. Until then its row shows `–`. (#8)
- **Pi session tracking.** The app adds a small extension to tell agents apart and keeps your other extensions. There's nothing to approve. A Pi already running needs `/reload`, and until then its row shows `–`. (#8)
- **Softer bars from agents.** The gray bars agents draw behind your messages and their input box are now soft, rounded and the same height. (#8)
- **Usage limits in the sidebar.** A gauge in the sidebar's footer shows how much of your Claude Code, Codex and OpenCode Go subscriptions is left, each limit with its time to reset. Settings turns it off. (#6)
- **A warning before you run out.** Usage limits say when you'd run out at your current pace, and a toast warns you at 90%. (#7)
- **A Markdown reader.** Read Markdown files in the Files panel, opened from any terminal. (#5)
- **A new loader and start screen.** Working agents show a triangle loader, and with no space open you get an animated ram and a code trail. (#4)
- **The picker and Add a machine in the new design.** Both now match the rest of the app. (#6)

## [0.3.0] - 2026-10-31

### New
- **Group and color tabs.** Right-click a tab to group or color it. A folded group shows each tab as a small light, and the tab bar makes room as you drag.
- **A new Changes panel.** See unstaged or staged work, a commit, a branch or the last agent turn, beside a file tree you can filter.
- **Stage, revert and commit from the diff.** Act on a hunk, a file or the whole diff without leaving the panel.
- **Comment on a diff.** Hover a line to add a comment, then send your comments to an agent in the space.
- **Panels slide open and shut.** On a new install `cmd-shift-b` (`ctrl-shift-j`) shows or hides them. An existing `keys.json` needs `layout.toggle:panel` added under `layout:main`.

### Fixed
- Folders in the Files panel open faster on Windows.
- A folder you reopen in the Files panel shows its files at once.

## [0.2.0] - 2026-10-31

### New
- The app has a new name, a new logo, and its own settings folder.
- The app installs and updates from its own private link on macOS, Linux and Windows.
- The app sends no usage data or feedback.

## [0.1.10] - 2026-10-30

### Fixed
- Images that Claude Code, yazi and other programs draw with kitty placeholders show up instead of rows of boxes. (#110)
- Images are the right size and sharp on Retina and other HiDPI screens. (#70, thanks @wpdmitry)
- Hover effects work in Claude Code and other programs that track the mouse.
- A drag that starts in another pane no longer reaches nvim or tmux, and a drag inside one keeps working when you let go outside it.
- Dragging a selection past the top or bottom of a terminal scrolls it.
- Closing a tab or space no longer brings its terminals back as unnamed tabs for a moment. (#108)
- The + menu starts agents with 1 to 9 while it's open, and shows your own shortcuts. (#102, #133, thanks @notHuman9504)
- Add a machine lists every host in your SSH config and shows the install prompt on top. (#95)
- Your own alert sounds play, and sound changes apply without a restart.
- A layout block that shows the focused agent stays in your layout when that agent ends.
- The Files panel keeps your open folders and preview when you switch spaces. (#86, thanks @ruilopesm)
- Dragging a space in the sidebar shows where it will land. (#114, thanks @takahashi-seiryu)
- Long agent titles cut off before the pin and the time. (#127, thanks @rashim2104)
- The + above Spaces lines up with the sidebar button. (#121, thanks @weskor)
- On macOS, a slow mouse wheel scrolls terminals. (#80, thanks @juanibiapina)
- On macOS, Cmd+V pastes copied files and screenshots into agents. (#105, thanks @WesleyBLDC)
- On macOS, Cmd+Shift+[ and ] switch tabs, and other Shift+punctuation shortcuts work.
- On macOS, Option types [ ] { } on ABC-QWERTZ and ABC-AZERTY.
- On macOS, Vietnamese Telex and other input methods compose. (#93)
- On macOS, keys typed with Fn held, like Fn+Esc for a backtick, reach terminals.
- On macOS, agents started from the + menu load your login setup, like Homebrew's PATH.
- On Windows, Ctrl+V pastes text, like Windows Terminal.
- On Windows, the Files panel opens folders with spaces or parentheses in their path. (#130)
- On Windows, the window buttons line up and stay crisp at every display scale.
- On Linux, Chinese typed through fcitx or ibus on X11 comes out right. (#97)
- On Linux, accent keys no longer type a stray character first. (#87, thanks @ruilopesm)
- On Linux, right-clicking a tab no longer opens the window manager's menu too. (#79, thanks @dev-gvs)
- `terminal.open` with a command starts in the folder you give it.
- `herdr-app check` no longer crashes on mods with scrolling lists or layout animations.

## [0.1.9] - 2026-10-30

### Fixed
- On macOS, updates keep Herdr's Apple signature again, so macOS stops forgetting the permissions you gave Herdr.
- Herdr no longer uses CPU in the background when the Changes or Files panel is open in a git repo.
- Mods use less CPU while they wait for work.

## [0.1.8] - 2026-10-30

### New
- **Option works as Alt on macOS.** Claude Code's Option shortcuts work, automatically on US keyboards. Change it with `option_as_alt` in settings.json.
- **Programs can copy to your clipboard,** also from other machines. Pi's or Claude Code's own mouse selection lands on your clipboard.
- **Your own commands in the + menu.** Entries in programs.json show up, shell functions included.

### Fixed
- Accent keys work on macOS and with ibus on Linux, and Caps Lock types capitals on macOS.
- @, [ and friends type on Slovenian, German and other Mac layouts in every program.
- Terminal colors show exactly as programs set them, so powerline prompts look right.
- Double-click selects a word, triple-click a line.
- Agents start from the + menu under fish, and one that fails at launch says why.
- On macOS, the window buttons stay clear of a narrow sidebar and the tabs.
- You can type a commit message in the Changes panel.
- Spaces named with emoji or accents work everywhere.
- The font list in Settings scrolls on its own.
- A downloaded update installs at the next start, even after a crash.

## [0.1.7] - 2026-10-29

### Fixed
- Herdr no longer freezes when a terminal shows an older Nerd Font icon it has no picture for, like some powerlevel10k battery icons. It draws them as text instead.

## [0.1.6] - 2026-10-29

### New
- **Coming from herdr?** The welcome says what carries over and gives you one line for your agent to bring your keybinds and settings across. Open it again with Show the welcome again in the command palette.
- **Updates at a glance.** Settings → Updates shows the app and the core on one row each, with What's new a click away.
- **herdr-core updates with Herdr.** After Herdr updates, its core moves to the latest version too. Your terminals keep running.
- **Screenshots in feedback.** Drop images straight onto the feedback form.

### Fixed
- Paste and copy in a peek go to the terminal you're peeking at, not the agent behind it.
- Scroll back through thousands of lines instead of a few hundred.
- Mod data, like topics and colors, can't get lost if Herdr closes in the middle of saving.
- Commands with an argument they don't know say so instead of acting on the current terminal.
- On Windows, file links at the end of a sentence open the right file.

## [0.1.5] - 2026-10-27
<!-- spotlight -->

### New
- **Drag panes where you want them.** Hover the top of a pane and grab the dots. Drop it on another pane to swap them, or near an edge to put it beside. A highlight shows where it lands.
  ![Dragging a pane beside another](https://media.herdr.dev/0.1.5/pane-drag.webp)
- **Ctrl-click a terminal to peek at it.** When an agent mentions another terminal, like t2, Ctrl-click (Cmd on macOS) its address to see it over your tab. Go to jumps there.
  ![Peeking at a terminal an agent mentioned](https://media.herdr.dev/0.1.5/peek.webp)
- **Agents can see the window.** `herdr-app shot` saves a picture of Herdr as it looks right now, so an agent building a mod can check its work. `herdr-app --skill` and `hc --skill` teach an agent the rest.
- **What changed, after every update.** Release notes like these, in Settings → Updates, including versions you skipped.

### Fixed
- nvim and other full-screen programs redraw right after you resize their pane.
- On Windows, AltGr and accent keys type the right characters, and Shift+Enter adds a new line in Claude Code.
- On Windows, new terminals start in PowerShell 7 when you have it, and Herdr follows their folder.
- On macOS, Herdr keeps the permissions you gave it across updates.
- Short menus open next to the pointer instead of near the top of the window.
- Removing a worktree asks once, then removes it.
- Mods can fetch from the web, know their size, and clean up when they close.

## [0.1.4] - 2026-10-23
<!-- spotlight -->

### New
- **See the agents that need you first.** Pick Priority beside the Agents title: agents waiting on you, then the ones that just finished, then the ones still working. Grouped by space is still there.
- **Pin the ones you're watching.** Hover an agent and click the pin. Pinned agents stay on top in both views until they end.
- **Fold what you don't need.** Click a space or section header to fold it; the header still shows how many agents are inside.

### Fixed
- Temporary agent sandboxes stay out of your spaces and machine lists.
- The agents list keeps its place when you scroll.
- An agent you're in moves to its new section right away.
- A pane closes when its terminal finishes instead of showing “has finished”.
- On macOS, the red close button hides Herdr instead of leaving it without a window.
- Mods reload cleanly when you save them, and tell you when a save didn't load.
