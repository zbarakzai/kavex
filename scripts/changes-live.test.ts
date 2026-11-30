import { expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const idle = () => new Promise<never>(() => {});
let cwd: string;
const watchers = new AbortController();

mock.module("gpui-kit", () => ({ View: class {}, div() {}, image() {}, svg() {} }));
mock.module("gpui-base", () => ({
  h_flex() {}, v_flex() {}, v_virtual_list() {}, Input: {}, Scrollbar: {}, Popover: {}, HoverCard: {},
  InputState: { new: () => ({ on() {} }) },
  VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
}));
mock.module("herdr", () => ({
  agents() {}, hc() {}, appHome() {}, theme() {}, run() {}, openOverlay() {}, notify() {}, window() {},
  spaces: () => [],
  panes: () => [],
  focused: () => ({ cwd }),
  layout: () => null,
  props: () => ({ overlay: "changes" }),
  nextCommand: idle,
  exec: async (command: string, args: string[], options: { cwd: string }) => {
    try {
      const stdout = execFileSync(command, args, { cwd: options.cwd, encoding: "utf8", stdio: "pipe" });
      return { code: 0, stdout, stderr: "" };
    } catch (e: any) {
      if (typeof e.status !== "number") throw e;
      return { code: e.status, stdout: e.stdout, stderr: e.stderr };
    }
  },
  readTextFile: (path: string) => readFile(path, "utf8"),
  watchFolder: (path: string) => new Promise<string[]>((resolve, reject) => {
    if (watchers.signal.aborted) return reject(watchers.signal.reason);
    const watcher = watch(path, { recursive: true, signal: watchers.signal }, (_event, file) => {
      watcher.close();
      resolve([join(path, file ?? "")]);
    });
    watcher.once("error", reject);
    watcher.once("close", () => reject(new Error("Watcher closed")));
  }),
}));

(globalThis as any).localStorage = {
  getItem: (name: string) => name === "view" ? '{"scope":"branch"}' : null,
  setItem() {},
};
const Changes = (await import("../defaults/mods/changes/main.js")).default;

test("the open branch tree follows a folder move and removal while the terminal still reports the old path", async () => {
  const root = mkdtempSync(join(tmpdir(), "kavex-live-changes-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  cwd = join(root, "nested", "before");
  const moved = join(root, "nested", "after");
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const cx = {
    focus_handle() {},
    notify() {},
    spawn(task: (context: any) => Promise<void>) { void task(cx); },
    timer: {
      // Only filesystem events can initiate refreshes after the initial load.
      every() {},
      after(ms: number, task: (context: any) => void) {
        const timer = setTimeout(() => { timers.delete(timer); task(cx); }, ms);
        timers.add(timer);
      },
    },
  };
  const panel = new Changes();
  const tree = () => panel.treeList.filter((row: any) => row.kind === "file")
    .map(({ file }: any) => ({ path: file.path, deleted: Boolean(file.isDeleted) }));
  async function expectTree(expected: { path: string; deleted: boolean }[]) {
    const deadline = Date.now() + 5000;
    while (JSON.stringify(tree()) !== JSON.stringify(expected) && Date.now() < deadline) await Bun.sleep(20);
    expect(tree()).toEqual(expected);
  }
  try {
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "tracked.txt"), "base\n");
    git("init", "-qb", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    git("add", "-A");
    git("commit", "-qm", "base");
    git("switch", "-qc", "feature");
    writeFileSync(join(cwd, "tracked.txt"), "changed\n");

    panel.init({}, cx);
    await expectTree([{ path: "nested/before/tracked.txt", deleted: false }]);

    renameSync(cwd, moved);
    await expectTree([
      { path: "nested/after/tracked.txt", deleted: false },
      { path: "nested/before/tracked.txt", deleted: true },
    ]);

    rmSync(moved, { recursive: true });
    await expectTree([{ path: "nested/before/tracked.txt", deleted: true }]);
  } finally {
    watchers.abort();
    for (const timer of timers) clearTimeout(timer);
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
