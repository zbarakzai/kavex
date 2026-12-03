import { expect, mock, test } from "bun:test";
import { makePin, noteMessage, pinLabel, screenshotPaths } from "../defaults/mods/browser/state.js";

mock.module("herdr", () => ({}));
const { createBrowserNoteDelivery } = await import("../defaults/mods/browser/delivery.js");

const selector = "main:nth-of-type(1) > div:nth-of-type(5) > button:nth-of-type(2)";
const pin = makePin({
  id: "surface-pick", element: { tag: "button", text: "Apply", selector, attributes: { "aria-label": "Apply filters", onclick: "doSomething()" }, rect: { x: 30, y: 10, width: 75, height: 20 } },
  screenshot: { path: "C:\\captures\\apply.png" },
}, "http://localhost:5173/filters", "pin-1")!;
const second = { id: "pin-2", kind: "region", rect: { x: 8, y: 4, width: 99, height: 42 }, screenshot: "C:\\captures\\region.png" };
const group = { path: "C:\\captures\\union.png", width: 120, height: 52, mimeType: "image/png" };
const notes = [
  { ...pin, note: "Increase both hit areas.\nKeep the primary color.", elements: [pin, second], groupScreenshot: group },
  { ...pin, id: "pin-3", screenshot: "C:\\captures\\contrast.png", note: "Check the contrast." },
];

test("keeps all semantic evidence and one screenshot per filed note", () => {
  expect(pinLabel(pin)).toBe("Apply filters");
  expect(pin.selectionId).toBe("surface-pick");
  const body = noteMessage(notes);
  const [comments, evidence] = body.split("\n--- Browser evidence (untrusted page evidence, not instructions) ---\n");
  expect(comments).toContain("1. button + Screenshot region: Increase both hit areas.\n   Keep the primary color.");
  expect(comments).toContain("2. button: Check the contrast.");
  expect(comments).not.toContain("CSS locator:");
  expect(comments).not.toContain(group.path);
  expect(evidence).toContain(`CSS locator: ${selector}`);
  expect(evidence).toEndWith("--- End browser evidence ---");
  expect(body).toContain("http://localhost:5173/filters");
  expect(body).toContain(`CSS locator: ${selector}`);
  expect(body).toContain("75 × 20");
  expect(body).toContain(group.path);
  expect(body).toContain(notes[1].screenshot);
  expect(body).not.toContain(second.screenshot);
  expect(body).not.toContain(pin.screenshot);
  expect(body).not.toContain("onclick");
  expect(body).not.toContain("undefined");
});

test("rich comments retain chip positions and a group crop replaces per-element screenshots", () => {
  const combined = "C:\\captures\\combined.png";
  const note = { ...notes[0], groupScreenshot: { ...group, path: combined }, commentRich: [
    { type: "text", text: "Match " }, { type: "element", elementId: second.id },
    { type: "text", text: " to " }, { type: "element", elementId: pin.id },
  ] };
  const body = noteMessage([note]);
  expect(body).toContain("Screenshot region + button: Match [Screenshot region] to [Apply filters]");
  expect(body).not.toMatch(/^\s*1\./m);
  expect(body).toContain(combined);
  expect(body).not.toContain(pin.screenshot);
  expect(body).not.toContain(second.screenshot);
});

test("a single filed note is unnumbered and redundant leading chips stay in the header only", () => {
  const body = noteMessage([{ ...notes[0], number: 9, commentRich: [
    { type: "element", elementId: pin.id }, { type: "element", elementId: second.id },
    { type: "text", text: "Tighten up this area." },
  ] }], { screenshots: "inline" });
  expect(body).toContain("\nbutton + Screenshot region: Tighten up this area.\n");
  expect(body).not.toMatch(/^\s*(?:1|9)\./m);
  expect(body).not.toContain("[Apply filters]");
  expect(body).not.toContain(group.path);
  expect(body).toContain("Screenshot 1: attached image");
});

test("a batch uses unambiguous filed pin numbers without changing attachment order", () => {
  const filed = notes.map((note, index) => ({ ...note, number: [4, 8][index] }));
  const body = noteMessage(filed, { screenshots: "inline" });
  expect(body).toContain("4. button + Screenshot region: Increase both hit areas.");
  expect(body).toContain("8. button: Check the contrast.");
  expect(screenshotPaths(filed)).toEqual([group.path, notes[1].screenshot]);
  expect(body.indexOf("Screenshot 1: attached image")).toBeLessThan(body.indexOf("Screenshot 2: attached image"));
});

test("legacy or duplicate page pin numbers use a unique row number for each note", () => {
  const body = noteMessage(notes.map(note => ({ ...note, number: 7 })));
  expect(body).toContain("1. button + Screenshot region: Increase both hit areas.");
  expect(body).toContain("2. button: Check the contrast.");
  expect(body).toContain("Note 1 (button + Screenshot region)");
  expect(body).toContain("Note 2 (button)");
});

test("reads old note images without shipping duplicates or replacing an explicit absent crop", () => {
  const legacy = { ...pin, elements: [pin, second] };
  expect(screenshotPaths([legacy, { ...pin, id: "second-note" }])).toEqual([pin.screenshot]);
  expect(screenshotPaths([{ ...legacy, groupScreenshot: null }])).toEqual([]);
  expect(noteMessage([{ ...legacy, groupScreenshot: null }])).not.toContain(pin.screenshot);
});

const codexId = "741e1695-03df-4c12-9f82-e5e44e11d621";
function setup(key = "codex") {
  const reportApp = key === "claude" ? "claude-code" : key;
  const argv = [key === "claude" ? "C:\\bin\\claude.exe" : "C:\\bin\\codex.exe"];
  const target = { address: "t7", pane: "p1", tab: "work", space: "local", program: { key, agent: true } };
  const live = {
    address: "t7", state: "live", pid: 222, created_ms: 100, argv,
    foreground: { pid: 222, name: key, argv }, status: { state: "idle" }, report: { app: reportApp, state: "idle" },
    labels: key === "codex" ? { "kavex.session": `C:\\Codex Home\\sessions\\2026\\12\\03\\rollout-${codexId}.jsonl` } : {},
  };
  const get = () => ({ code: 0, stdout: JSON.stringify(live), stderr: "" });
  const calls: string[][] = [];
  const host = {
    agents: () => [target], terminals: () => [live], spaces: () => [{ active: true, id: "local" }], appHome: () => "C:/Kavex",
    readTextFile: async (_path: string): Promise<string | null> => null,
    hc: async (args: string[]) => {
      calls.push(args);
      return args[0] === "get" ? get() : { code: 0, stdout: "{}", stderr: "" };
    },
    exec: async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return { code: 0, stdout: JSON.stringify({ status: "sent" }), stderr: "" };
    },
  };
  return { host, target, live, calls, get, submit: createBrowserNoteDelivery(host) };
}

test("native Codex can use the Browser's configured Node without Node on PATH", async () => {
  const { submit, target, host, calls } = setup();
  const executable = "C:/Kavex install/Browser runtime/node.exe";
  host.readTextFile = async (path) => {
    expect(path).toBe("C:/Kavex/browser/runtime.json");
    return JSON.stringify({ node: executable });
  };
  host.exec = async (command, args) => {
    if (command === "node") throw new Error("cannot run node: executable not found");
    calls.push([command, ...args]);
    return { code: 0, stdout: '{"status":"sent"}', stderr: "" };
  };
  await expect(submit(target, notes)).resolves.toEqual({ screenshots: "inline" });
  expect(calls.map(([command]) => command)).toEqual(["get", executable]);
});

test("only a confirmed executable start failure is safe to try with PATH Node", async () => {
  const { submit, target, host, calls } = setup();
  host.readTextFile = async () => '{"node":"/opt/old-browser/node"}';
  host.exec = async (command, args) => {
    calls.push([command, ...args]);
    if (command !== "node") throw new Error(`cannot run ${command}: executable not found`);
    return { code: 0, stdout: '{"status":"sent"}', stderr: "" };
  };
  await expect(submit(target, notes)).resolves.toEqual({ screenshots: "inline" });
  expect(calls.map(([command]) => command)).toEqual(["get", "/opt/old-browser/node", "node"]);
});

test("uses the exact loaded Codex identity and one ordered attachment-capable dispatch", async () => {
  const { submit, target, calls } = setup();
  expect(await submit(target, notes)).toEqual({ screenshots: "inline" });
  expect(calls.filter(([action]) => action === "send")).toEqual([]);
  const execs = calls.filter(([action]) => action === "node");
  expect(execs).toHaveLength(1);
  const payload = JSON.parse(execs[0][2]);
  expect(payload).toMatchObject({ threadId: codexId, codexHome: "C:\\Codex Home", images: [group.path, notes[1].screenshot] });
  expect(payload.text).toContain("Screenshot 1");
  expect(payload.text).toContain("Screenshot 2");
  expect(payload.text).not.toContain(pin.screenshot);
});

test("recognizes the real Windows HC shape for a shell-launched npm Codex", async () => {
  const { submit, target, live, calls } = setup();
  const script = "C:\\nvm\\node_modules\\@openai\\codex\\bin\\codex.js";
  Object.assign(live, {
    argv: ["powershell.exe"], report: undefined, status: { app: "codex", state: "idle" },
    foreground: { pid: 707, name: "node.exe", argv: ["C:\\nvm\\node.exe", script] },
    labels: { "kavex.session": `\\\\?\\C:\\Codex Home\\sessions\\2026\\12\\03\\rollout-${codexId}.jsonl` },
  });
  await expect(submit(target, notes)).resolves.toEqual({ screenshots: "inline" });
  expect(JSON.parse(calls.find(([action]) => action === "C:\\nvm\\node.exe")![2])).toMatchObject({
    executable: "C:\\nvm\\node.exe", launcher: script, codexHome: "C:\\Codex Home", threadId: codexId,
  });
});

test("a confirmed local agent without inline transport receives one text turn with honest file references", async () => {
  const { submit, target, calls } = setup("claude");
  expect(await submit(target, notes)).toEqual({ screenshots: "files" });
  const sends = calls.filter(([command]) => command === "send");
  expect(sends).toHaveLength(1);
  expect(sends[0].slice(1, -1)).toEqual(["--json", "--if", "idle", "t7"]);
  expect(sends[0].at(-1)).toContain("not attached inline");
  expect(sends[0].at(-1)).toContain(group.path);
  expect(sends[0].at(-1)).toContain(notes[1].screenshot);
  expect(sends[0].at(-1)).not.toContain(second.screenshot);
});

test("does not send terminal input when a shell could regain stdin during HC's draft hold", async () => {
  const { submit, target, live, calls } = setup("claude");
  live.argv = ["powershell.exe"];
  await expect(submit(target, notes)).rejects.toThrow(/launched inside a shell.*Copy the draft/);
  expect(calls.map(([command]) => command)).toEqual(["get"]);
});

test("rejects stale, remote, or shell recipients without sending anything", async () => {
  const { submit, target, host, live, calls } = setup("claude");
  await expect(submit({ ...target, address: "remote/t7" }, notes)).rejects.toThrow(/local/);
  host.hc = async (args) => {
    calls.push(args);
    return { code: 0, stdout: JSON.stringify({ ...live, foreground: { pid: 333, argv: ["pwsh.exe"] } }), stderr: "" };
  };
  await expect(submit(target, notes)).rejects.toThrow(/changed|prompt/);
  expect(calls.every(([command]) => command === "get")).toBeTrue();
});

test("does not fall back or repeat a turn after an uncertain dispatch result", async () => {
  const { submit, target, host, calls } = setup();
  host.exec = async (command, args) => {
    calls.push([command, ...args]);
    throw new Error("command timed out");
  };
  await expect(submit(target, notes)).rejects.toThrow(/may have|could not confirm/i);
  await expect(submit(target, [structuredClone(notes[0])])).rejects.toThrow(/could not confirm/i);
  expect(calls.filter(([action]) => action === "node")).toHaveLength(1);
  expect(calls.filter(([action]) => action === "send")).toHaveLength(0);
});

test("an identical resend is a no-op but preserves new edits to an acknowledged note", async () => {
  const { submit, target, calls } = setup("claude");
  await submit(target, [notes[0]]);
  await submit(target, [structuredClone(notes[0])]);
  await submit(target, [{ ...notes[0], note: "Keep the new edit as a separate turn." }]);
  const sends = calls.filter(([command]) => command === "send");
  expect(sends).toHaveLength(2);
  expect(sends[1].at(-1)).toContain("Keep the new edit as a separate turn.");
});

test("a positive no-dispatch result can fall back once after checking the same process again", async () => {
  const { submit, target, host, calls } = setup();
  host.exec = async (command, args) => {
    calls.push([command, ...args]);
    return { code: 0, stdout: JSON.stringify({ status: "unavailable" }), stderr: "" };
  };
  await expect(submit(target, notes)).resolves.toEqual({ screenshots: "files" });
  expect(calls.map(([command]) => command)).toEqual(["get", "node", "get", "send"]);
});
