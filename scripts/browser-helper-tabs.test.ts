import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, mock, test } from "bun:test";

let launch: () => unknown;
mock.module("playwright-core", () => ({ chromium: { launchPersistentContext: () => launch() } }));
const { BrowserController } = await import("../browser-helper/controller.mjs");

class Page extends EventEmitter {
  address = "about:blank";
  closed = false;
  captures = 0;
  mouse = { click: async () => {} };
  url() { return this.address; }
  title() { return Promise.resolve(this.address); }
  isClosed() { return this.closed; }
  viewportSize() { return { width: 1000, height: 700 }; }
  schemes: (string | null)[] = [];
  mainFrame() { return this; }
  async emulateMedia({ colorScheme }: { colorScheme: string | null }) { this.schemes.push(colorScheme); }
  async close() { this.closed = true; this.emit("close"); }
  async screenshot() { this.captures++; throw new Error("no image in fake page"); }
}

function fixture() {
  const page = new Page();
  const context = Object.assign(new EventEmitter(), {
    pages: () => [], newPage: async () => { context.emit("page", page); return page; },
    close: async () => { await page.close(); },
    newCDPSession: async () => ({
      on() {}, async send() { return { entries: [{ url: page.address, title: "" }], currentIndex: 0, frameTree: { frame: { id: "root" } } }; },
    }),
  });
  return { context, page };
}

test("hiding a tab takes effect even while Chromium is opening it", async () => {
  const profile = await mkdtemp(join(import.meta.dir, ".browser-tabs-"));
  const { context, page } = fixture();
  const starting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<typeof context>();
  launch = () => { starting.resolve(); return resume.promise; };
  const browser = new BrowserController({ profile, emit() {} });
  try {
    await browser.request("tab-a", "visibility", { visible: true });
    const read = browser.request("tab-a", "state", {});
    await starting.promise;
    let hiddenBeforeLaunch = false;
    const hidden = browser.request("tab-a", "visibility", { visible: false }).then(() => { hiddenBeforeLaunch = true; });
    await Promise.resolve();
    const wasHiddenBeforeLaunch = hiddenBeforeLaunch;
    resume.resolve(context);
    await Promise.all([read, hidden]);
    expect(JSON.parse(await readFile(join(profile, "runtime.json"), "utf8"))).toEqual({ node: process.execPath });
    expect(wasHiddenBeforeLaunch).toBe(true);
    await Bun.sleep(30);
    expect(page.captures).toBe(0);
    await browser.request("tab-a", "close", {});
    expect(page.closed).toBe(true);
  } finally {
    await browser.dispose();
    await rm(profile, { recursive: true, force: true });
  }
});

test("a queued agent command cannot run after its tab was hidden", async () => {
  const profile = await mkdtemp(join(import.meta.dir, ".browser-tabs-"));
  const { context, page } = fixture();
  launch = () => context;
  const browser = new BrowserController({ profile, emit() {} });
  try {
    page.address = "http://localhost:5173/";
    await browser.request("tab-a", "visibility", { visible: true });
    await browser.request("tab-a", "state", {});
    const read = browser.request("tab-a", "history", { localOnly: true });
    const hidden = browser.request("tab-a", "visibility", { visible: false });
    await expect(read).rejects.toThrow("visible loopback pages");
    await hidden;
    expect(page.closed).toBe(false);
  } finally {
    await browser.dispose();
    await rm(profile, { recursive: true, force: true });
  }
});

test("failure while attaching a page closes it", async () => {
  const profile = await mkdtemp(join(import.meta.dir, ".browser-tabs-"));
  const { context, page } = fixture();
  context.newCDPSession = async () => { throw new Error("attach failed"); };
  launch = () => context;
  const browser = new BrowserController({ profile, emit() {} });
  try {
    await expect(browser.request("tab-a", "state", {})).rejects.toThrow("attach failed");
    expect(page.closed).toBe(true);
  } finally {
    await browser.dispose();
    await rm(profile, { recursive: true, force: true });
  }
});

test("a human-opened popup is adopted once without reloading, and abandoned pages close", async () => {
  const profile = await mkdtemp(join(import.meta.dir, ".browser-tabs-"));
  const { context, page: opener } = fixture();
  const popups: { token: string; activate: boolean }[] = [];
  launch = () => context;
  const browser = new BrowserController({ profile, emit(_id: string, event: string, data: any) {
    if (event === "popup") popups.push(data);
  } });
  try {
    opener.address = "http://localhost:5173/";
    await browser.request("opener", "visibility", { visible: true });
    await browser.request("opener", "state", {});
    // A page the opener reaches by itself loads in its host's scheme; a stopped load gives the old one back.
    await browser.request("opener", "appearance", { scheme: "system", schemes: { "localhost:4000": "dark" } });
    const load = (url: string) => ({ url: () => url, method: () => "GET", resourceType: () => "document", isNavigationRequest: () => true, frame: () => opener, failure: () => ({ errorText: "net::ERR_ABORTED" }) });
    opener.emit("request", load("http://localhost:4000/next"));
    expect(opener.schemes.at(-1)).toBe("dark");
    opener.emit("requestfailed", load("http://localhost:4000/next"));
    expect(opener.schemes.at(-1)).toBe(null);

    const unprompted = new Page();
    opener.emit("popup", unprompted);
    expect(unprompted.closed).toBe(true);
    expect(popups).toHaveLength(0);

    const child = new Page();
    child.address = "http://localhost:5173/child";
    Object.assign(child, { context: () => context });
    opener.mouse.click = async () => { opener.emit("popup", child); };
    await browser.request("opener", "pointer", { kind: "click", x: 10, y: 10 });
    expect(popups).toHaveLength(1);
    const { token, activate } = popups[0];
    expect(activate).toBe(true);
    await expect(browser.request("opener", "adopt", { token, localOnly: true })).rejects.toThrow("visible loopback pages");
    expect(await browser.request("child", "adopt", { token })).toMatchObject({ url: child.address });
    expect(child.closed).toBe(false);
    await expect(browser.request("duplicate", "adopt", { token })).rejects.toThrow();

    const abandoned = new Page();
    abandoned.address = child.address;
    opener.mouse.click = async () => { opener.emit("popup", abandoned); };
    await browser.request("opener", "pointer", { kind: "click", x: 10, y: 10, button: "middle" });
    expect(popups.at(-1)).toMatchObject({ activate: false });
    await browser.request("opener", "close", {});
    expect(abandoned.closed).toBe(true);
    expect(child.closed).toBe(false);
    await browser.request("child", "close", {});
    expect(child.closed).toBe(true);
  } finally {
    await browser.dispose();
    await rm(profile, { recursive: true, force: true });
  }
});

test("a page dialog never holds up reads, and Stay ends the navigation its prompt refused", async () => {
  const profile = await mkdtemp(join(import.meta.dir, ".browser-tabs-"));
  const { context, page } = fixture();
  const events: any[] = [];
  launch = () => context;
  const browser = new BrowserController({ profile, emit(_id: string, event: string, data: any) {
    if (event === "dialog") events.push(data);
  } });
  try {
    page.address = "http://localhost:5173/form";
    await browser.request("tab-a", "visibility", { visible: true });
    await browser.request("tab-a", "state", {});
    const answers: string[] = [];
    Object.assign(page, {
      title: () => new Promise(() => {}),
      reload: () => {
        page.emit("dialog", { type: () => "beforeunload", message: () => "", dismiss: async () => { answers.push("stay"); } });
        return new Promise(() => {});
      },
    });
    const reload = browser.request("tab-a", "reload", {});
    while (!events.length) await Bun.sleep(1);
    expect(events[0]).toMatchObject({ kind: "beforeunload", url: page.address });
    expect(await browser.request("tab-a", "state", {})).toMatchObject({ loading: true, title: page.address });
    expect(await browser.request("tab-a", "console", {})).toEqual([]);
    page.title = () => Promise.resolve("Form");
    await browser.request("tab-a", "dialog", { accept: false });
    expect(await reload).toMatchObject({ loading: false, error: null, title: "Form", url: page.address });
    expect(answers).toEqual(["stay"]);
    expect(events.at(-1)).toBeNull();
  } finally {
    await browser.dispose();
    await rm(profile, { recursive: true, force: true });
  }
}, 5_000);
