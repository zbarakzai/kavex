import { test, expect, mock } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const element = () => new Proxy({}, { get: (_t, _k, self) => () => self });
mock.module("gpui-kit", () => ({ div: element, image: element, svg: element }));
mock.module("gpui-base", () => ({ h_flex: element, v_flex: element }));
mock.module("herdr", () => ({ layout: () => null, run: () => {}, shared: () => null }));
const { look, GROUP_COLORS, groupHue, popoverOn } = await import("../defaults/mods/spaces/look.js");
const { HUES } = await import("../defaults/mods/tabs/groups.js");
const { TURN } = await import("../defaults/mods/agents/loader.js");
const { fileIconPath, folderIconPath } = await import("../defaults/mods/files/filetypes.js");

const root = fileURLToPath(new URL("../defaults/", import.meta.url));
const kavex = JSON.parse(readFileSync(join(root, "themes/kavex.json"), "utf8"));

// What a theme without the design's names resolves to: only what src/settings.rs always gives.
const plain = Object.fromEntries(["background", "canvas", "chrome", "surface", "raised", "hover", "selected", "border", "input", "foreground", "muted", "dim",
  "accent", "accent_foreground", "working", "blocked", "done", "idle", "unknown", ...Array.from({ length: 16 }, (_, i) => `ansi${i}`)].map((name) => [name, "#123456"]));

test("every mod's look.js is the same file", () => {
  const copies = ["mods", "frame"].flatMap((folder) => readdirSync(join(root, folder))
    .map((mod) => join(root, folder, mod, "look.js")).filter(existsSync).map((path) => readFileSync(path, "utf8")));
  expect(copies.length).toBeGreaterThan(1);
  expect(new Set(copies).size).toBe(1);
});

test("mods that share a file keep the same copy", () => {
  for (const [file, mods] of [["worker.js", ["agents", "tab-menu", "prompt"]], ["groups.js", ["tabs", "tabs-column", "tab-menu"]], ["filetypes.js", ["files", "changes"]], ["tooltip.js", ["agents", "spaces", "workspace-chrome"]], ["symbols-theme.js", ["files", "changes"]], ["panel.js", ["files", "changes"]], ["checks.js", ["usage", "workspace-chrome"]], ["codex-probe.js", ["usage", "workspace-chrome"]], ["provider-cli.js", ["usage", "workspace-chrome"]], ["provider-network.js", ["usage", "workspace-chrome"]], ["provider-plans.js", ["usage", "workspace-chrome"]], ["provider-readers.js", ["usage", "workspace-chrome"]], ["provider-host.js", ["usage", "workspace-chrome"]], ["provider-owner.js", ["usage", "workspace-chrome"]], ["provider-opencode.js", ["usage", "workspace-chrome"]], ["copilot-probe.js", ["usage", "workspace-chrome"]]] as const) {
    expect(new Set(mods.map((mod) => readFileSync(join(root, "mods", mod, file), "utf8"))).size, file).toBe(1);
  }
});

test("Customize and the footer keep the same skills.js", () => {
  expect(readFileSync(join(root, "mods/customize/skills.js"), "utf8")).toBe(readFileSync(join(root, "mods/workspace-chrome/skills.js"), "utf8"));
});

test("every copy of the loader is the same file, and only the loader and the ring spin", () => {
  const mods = readdirSync(join(root, "mods")).map((mod) => join(root, "mods", mod));
  const screens = [...mods, join(root, "frame/settings")];
  const copies = screens.map((dir) => join(dir, "loader.js")).filter(existsSync);
  expect(copies.length).toBe(12);
  expect(new Set(copies.map((path) => readFileSync(path, "utf8"))).size).toBe(1);
  for (const dir of screens) {
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".js") && name !== "loader.js" && name !== "look.js")) expect(readFileSync(join(dir, file), "utf8"), `${dir}/${file}`).not.toContain(".spin(");
  }
});

test("the loader turns once a second and takes its color from the theme", () => {
  expect(TURN).toBe(1000);
  expect(readFileSync(join(root, "mods/agents/loader.js"), "utf8")).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  for (let p = 1; p <= 100; p += 1) expect(existsSync(join(root, `mods/workspace-chrome/icons/ring/arc-${p}.svg`)), `arc-${p}`).toBe(true);
});

test("the kavex theme's values come through untouched", () => {
  const k = look(kavex.colors);
  expect(k.panel).toBe("#181818");
  expect([k.row_name, k.row_selected_strong, k.hover, k.row_ring, k.accent]).toEqual(["#EDEDED", "#222222", "#1A1A1A", "#8F7BFF", "#8F7BFF"]);
  expect(k.status.blocked).toEqual({ label: "NEEDS YOU", word: "Needs you", bg: "#FFC94D24", fg: "#FFD778", dot: "#FFC94D" });
  expect(k.status.failed).toEqual({ label: "FAILED", word: "Failed", bg: "#FF7A7A21", fg: "#FF7A7A", dot: "#FF7A7A" });
  expect([k.solid, k.solid_foreground, k.agent_ring_arc_high, k.rail]).toEqual(["#FFFFFF", "#101010", "#FFC94D", "#383838"]);
});

test("the light theme carries the design's light values", () => {
  const light = look(JSON.parse(readFileSync(join(root, "themes/kavex-light.json"), "utf8")).colors);
  expect([light.canvas, light.surface, light.accent, light.blocked, light.solid, light.group_rose]).toEqual(["#EFEEEA", "#FFFFFF", "#6A55E6", "#E09A00", "#1A1A1A", "#C8457A"]);
});

test("menus separate from their host in both Kavex themes", () => {
  const light = look(JSON.parse(readFileSync(join(root, "themes/kavex-light.json"), "utf8")).colors);
  const dark = look(kavex.colors);
  expect(popoverOn(light, light.panel)).toBe(light.canvas);
  expect(popoverOn(light, light.canvas)).toBe(light.popover);
  expect(popoverOn(dark, dark.panel)).toBe(dark.popover);
  expect(popoverOn(dark, dark.canvas)).toBe(dark.popover);
});

test("no color is missing under a theme without the design's names", () => {
  const k = look(plain);
  const colors = Object.entries({ ...k, ...Object.fromEntries(Object.entries(k.status).flatMap(([name, s]) => Object.entries(s).filter(([part]) => part !== "label" && part !== "word").map(([part, value]) => [`${name}.${part}`, value]))) }).filter(([name]) => name !== "status" && name !== "groups");
  for (const [name, value] of colors) expect(value, name).toMatch(/^#[0-9a-f]{6}([0-9a-f]{2})?$/i);
});

test("the main layout omits the old Tabs column shortcut", () => {
  for (const [file, key] of [["keys.macos.json", "cmd-shift-r"], ["keys.json", "ctrl-shift-r"]] as const) {
    const keys = JSON.parse(readFileSync(join(root, file), "utf8"));
    expect(keys["layout:main"][key]).toBeUndefined();
    for (const section of ["global", "terminal"]) expect(keys[section][key], section).toBeUndefined();
  }
});

test("the picker and Add a machine take every color from the theme", () => {
  for (const mod of ["picker", "machine-add"]) expect(readFileSync(join(root, "mods", mod, "main.js"), "utf8"), mod).not.toMatch(/#[0-9a-f]{3,8}\b/i);
});

test("no framed overlay paints its own background over the rounded frame", () => {
  const screens = ["mods/picker", "mods/machine-add", "mods/tab-menu", "mods/file-menu", "mods/new-menu", "mods/confirm", "mods/menu", "mods/worktree", "mods/agents", "mods/help", "mods/toast", "mods/prompt", "mods/usage", "frame/palette", "frame/settings", "frame/whatsnew"];
  for (const screen of screens) expect(readFileSync(join(root, screen, "main.js"), "utf8"), screen).not.toContain(".bg(t.popover)");
});

test("every keyboard color has a distinct swatch and tint in both themes", () => {
  for (const name of ["kavex", "kavex-light"]) {
    const k = look(JSON.parse(readFileSync(join(root, "themes", name + ".json"), "utf8")).colors);
    const hues = HUES.map(color => groupHue(k, color));
    expect(new Set(hues)).toEqual(new Set(GROUP_COLORS.map(key => k.groups[key])));
    for (const part of ["text", "tint", "row"]) expect(new Set(hues.map(hue => hue[part])).size).toBe(8);
  }
});

test("groups saved under legacy color names keep their original mappings", () => {
  const k = look(kavex.colors);
  expect(groupHue(k, "violet").text).toBe("#F48FB1");
  expect(groupHue(k, "rose").text).toBe("#F48FB1");
  expect(groupHue(k, "ansi4").text).toBe("#6EA8FF");
  expect(groupHue(k, "ansi2").text).toBe("#62D2B4");
  expect(groupHue(k, "ansi3").text).toBe("#6EA8FF");
  expect(groupHue(k, "#ff0000").tint).toBe("#6EA8FF24");
});

test("Symbols resolves file names before suffixes, and longer suffixes first", () => {
  const paths = ["nested/package.JSON", "types.d.ts", "x.test.ts", "src/App.tsx", "lib.rs", "Dockerfile", ".gitignore", "a.constructor", "unknown"];
  const icons = ["node", "ts-types", "ts-test", "react-ts", "rust", "docker", "git", "document", "document"];
  expect(paths.map(fileIconPath)).toEqual(icons.map(name => `mods/files/symbols/icons/files/${name}.svg`));
});

test("Symbols uses the last folder in a compact folder row", () => {
  const paths = ["packages/SRC", "foo/.github", "config", "constructor"];
  const icons = ["folder-orange-code", "folder-github", "folder-config", "folder"];
  expect(paths.map(folderIconPath)).toEqual(icons.map(name => `mods/files/symbols/icons/folders/${name}.svg`));
});

test("Symbols matches mixed-case keys from the upstream theme", () => {
  expect(fileIconPath("docs/readme.md")).toBe("mods/files/symbols/icons/files/readme.svg");
  expect(fileIconPath("CLAUDE.md")).toBe("mods/files/symbols/icons/files/claude.svg");
  expect(fileIconPath("Caddyfile")).toBe("mods/files/symbols/icons/files/caddy.svg");
  expect(fileIconPath("syntax.TMLANGUAGE")).toBe("mods/files/symbols/icons/files/xml.svg");
  expect(folderIconPath("app/src/androidTest")).toBe("mods/files/symbols/icons/folders/folder-red-code.svg");
});

test("every icon in the Symbols theme is shipped", async () => {
  const { default: theme } = await import("../defaults/mods/files/symbols-theme.js");
  for (const [name, icon] of Object.entries(theme.iconDefinitions)) {
    expect(existsSync(join(root, "mods/files/symbols", icon.iconPath)), name).toBe(true);
  }
});

// Sizes in fixed steps, never per icon: an icon's art fills 19 of its 24 units, so 16 draws about
// 13 px, level with 13 px text, even alone in a button: a bigger one beside it looks oversized. A
// caret is 12, and only the welcome screen's tiles take 20. Brand logos keep their own
// dimensions; no-color is sized to its swatch.
test("interface icons come in three sizes", async () => {
  const steps: Record<string, number> = {};
  const bad: string[] = [];
  const paths = [...new Bun.Glob("{mods,frame}/**/*.js").scanSync({ cwd: root })].map((path) => path.replaceAll("\\", "/"));
  const args = "(?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*";
  for (const path of paths) {
    const source = await Bun.file(join(root, path)).text();
    if (/\.size\([^)]*\?/.test(source)) bad.push(`${path}: a size chosen per icon`);
    const uses = [
      ...[...source.matchAll(new RegExp(`\\bsvg\\((${args})\\)(?:\\.[a-z_]+\\([^()]*\\))*?\\.size\\((\\d+)\\)`, "g"))].map((m) => [m[1], m[2]]),
      ...[...source.matchAll(/\bicon\(("[a-z-]+"|name|more\.name),\s*(\d+)\)/g)].map((m) => [m[1], m[2]]),
    ];
    for (const [name, size] of uses) {
      if (!/workspace-chrome|^I\(|^"|^name$|more\.name|^icon$|menuIcon/.test(name) || /^"icons\/|no-color/.test(name)) continue;
      steps[size] = (steps[size] ?? 0) + 1;
      if (!(/chevron/.test(name) ? ["12", "16"] : path === "frame/welcome/main.js" ? ["16", "20"] : ["16"]).includes(size)) bad.push(`${path}: ${name} at ${size}`);
    }
  }
  expect(bad).toEqual([]);
  expect(Object.keys(steps).sort()).toEqual(["12", "16", "20"]);
});
