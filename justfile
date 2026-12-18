set windows-shell := ["powershell.exe", "-NoLogo", "-NoProfile", "-Command"]

notes-clip scene version="":
    bun scripts/notes-media.ts clip "{{scene}}" "{{version}}"

notes-upload version:
    bun scripts/notes-media.ts upload "{{version}}"

notes-check version:
    bun scripts/notes-media.ts check "{{version}}"

check: test

notices:
    bun scripts/notices.ts

# Before a release: tests, docs, the next version's notes and clips, then what
# changed since the last release, to review by hand.
[unix]
pre-release: test docs-check
    #!/usr/bin/env bash
    set -euo pipefail
    version=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
    last=$(git describe --tags --abbrev=0 --match 'v*')
    if grep -q "^## \[$version\]" CHANGELOG.md; then
      bun scripts/notes-media.ts check "$version"
    else
      echo "note: CHANGELOG.md has no [$version] entry yet: write the release notes before tagging."
    fi
    echo; echo "Since $last:"; git log --oneline "$last"..HEAD
    echo
    if git diff --quiet "$last"..HEAD -- src/SKILL.md; then
      echo "review: the agent manual (kavex --skill, src/SKILL.md) is unchanged since $last. Does it still match the changes above?"
    else
      echo "review: the agent manual (kavex --skill) changed since $last. Read it once more."
    fi
    echo "review: the mod guide (defaults/AGENTS.md), README.md and docs/ describe the changes above."

build:
    cargo build --locked

# Optional for a plain Cargo build. Source installers and packages stage their own copy.
[unix]
browser-helper:
    bash scripts/provision-browser target/debug/browser-helper

[windows]
browser-helper:
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/provision-browser.ps1 -Destination target/debug/browser-helper

# The session recovery suites use Node.js 24 for TypeScript stripping and SQLite.
test:
    bun test scripts/files.test.ts scripts/markdown.test.ts scripts/tab-groups.test.ts scripts/changes.test.ts scripts/look.test.ts
    bun test scripts/changes-resize.test.ts
    bun test scripts/changes-live.test.ts
    bun test scripts/tabs-column.test.ts
    bun test scripts/pointer-moves.test.ts
    bun test scripts/window-buttons.test.ts
    bun test scripts/tab-menu.test.ts
    bun test scripts/confirm.test.ts
    bun test scripts/new-menu.test.ts
    bun test scripts/browser.test.ts scripts/browser-ui.test.ts
    bun test scripts/browser-delivery.test.ts
    node --test --test-isolation=none scripts/browser-delivery-codex.test.cjs
    bun test scripts/browser-tabs.test.ts scripts/browser-helper-tabs.test.ts
    bun test scripts/settings.test.ts
    bun test scripts/file-menu.test.ts
    bun test scripts/reader.test.ts
    bun test scripts/start.test.ts
    bun test scripts/sessions.test.ts
    bun test scripts/antigravity.test.ts
    bun test scripts/antigravity-bridge.test.ts
    bun test scripts/session-recovery-adapters.test.ts
    bun test --timeout 20000 scripts/session-recovery-ui.test.ts
    node --test scripts/session-recovery-runtime.test.mjs scripts/session-recovery-capture.test.mjs scripts/session-recovery-more-capture.test.mjs
    bun test scripts/terminal-notes.test.ts
    bun test scripts/usage.test.ts
    bun test scripts/system-monitor.test.ts
    bun test scripts/usage-provider-cli.test.ts scripts/usage-provider-network.test.ts scripts/usage-provider-plans.test.ts
    bun test scripts/usage-provider-owner.test.ts
    bun test scripts/skills.test.ts
    bun test scripts/skills-page.test.ts
    bun test scripts/sidebar-fit.test.ts
    bun test scripts/sidebar-scroll.test.ts
    bun test scripts/recent-spaces.test.ts
    cargo test --locked

docs-generate: build
    bun scripts/docs.ts generate

docs-check: build
    bun test scripts/docs.test.ts
    bun scripts/docs.ts check

# This checkout beside an installed Kavex: its own window, home and core.
[unix]
dev:
    cargo build
    HC_SESSION=kavex-dev HERDR_APP_HOME=/var/tmp/kavex-dev/home XDG_STATE_HOME=/var/tmp/kavex-dev/state HERDR_APP_ID=kavex-dev HERDR_APP_NO_SOUND=1 target/debug/kavex

[linux]
install:
    bash scripts/install-linux

[macos]
install:
    bash scripts/install-macos

[windows]
install:
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-windows.ps1
