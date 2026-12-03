import { expect, test } from "bun:test";
import { addressFor, eligibleRecipients, errorHint, makePin, noteMessage } from "../defaults/mods/browser/state.js";
import { noteAnchor } from "../defaults/mods/browser/note-anchor.js";

test("the page note avoids the label and stays inside the fitted viewport", () => {
  const surface = { width: 800, height: 600 }, viewport = { width: 800, height: 400 };
  const anchor = (y: number) => noteAnchor({ viewport, element: { rect: { x: 750, y, width: 38, height: 20 } } }, surface);
  const nearTop = anchor(5)!;
  expect(nearTop.below).toBe(true);
  expect(parseFloat(nearTop.offset) / 100 * surface.height).toBeCloseTo(100 + 25 + 26);
  expect((parseFloat(nearTop.left) + parseFloat(nearTop.width)) / 100 * surface.width).toBeCloseTo(793);
  const nearBottom = anchor(360)!;
  expect(nearBottom.below).toBe(false);
  expect(parseFloat(nearBottom.offset) / 100 * surface.height).toBeCloseTo(100 + 40 + 26);
  expect(anchor(-40)).toBeNull();
});

test("the page note has a definite height and falls back if the preview is too short", () => {
  const viewport = { width: 700, height: 480 };
  const hit = { viewport, element: { rect: { x: 20, y: 45, width: 160, height: 40 } } };
  const height = (anchor: ReturnType<typeof noteAnchor>) => parseFloat(anchor!.height) / 100 * viewport.height;
  expect(height(noteAnchor(hit, viewport))).toBe(204);
  expect(height(noteAnchor(hit, viewport, 58))).toBeCloseTo(262);
  expect(noteAnchor({ ...hit, viewport: { width: 700, height: 200 } }, { width: 700, height: 200 })).toBeNull();
});

test("the location bar accepts HTTP(S) dev URLs and supplies a missing scheme", () => {
  expect(addressFor(" localhost:5173/preview?q=1 ")).toBe("http://localhost:5173/preview?q=1");
  expect(addressFor("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
  expect(addressFor("[::1]:8080")).toBe("http://[::1]:8080/");
  expect(addressFor("http://10.0.0.2")).toBe("http://10.0.0.2/");
  expect(addressFor("example.test")).toBe("https://example.test/");
  for (const value of ["", "file:///tmp/test.html", "javascript:window.alert(1)", "http://user:secret@localhost:5173"])
    expect(() => addressFor(value)).toThrow();
});

test("the active agent goes first and screenshots are only sent to local agents in this space", () => {
  const agent = (address: string, space: string) => ({ address, space });
  const active = [agent("t1", "s1"), agent("t5", "s2"), agent("t2", "s1"), agent("remote/t3", "s1")];
  expect(eligibleRecipients(active, "s1", "t2").map((a) => a.address)).toEqual(["t2", "t1"]);
  expect(eligibleRecipients(active, "s2", "t1").map((a) => a.address)).toEqual(["t5"]);
});

test("a dropped development server tells the person how to recover", () => {
  expect(errorHint("page.reload: net::ERR_CONNECTION_REFUSED")).toBe("Check that the server is running, then try again.");
  expect(errorHint("Browser dependencies are not installed.")).toBe("");
});

test("a pin holds notes and bounded, inert evidence instead of page instructions", () => {
  const pin = makePin({
    element: { tag: "button", selector: "#apply", text: "123\u001b[31m" + "a".repeat(2000), attributes: { class: "primary", onclick: "never interpret" } },
    screenshot: { path: "C:\\test dir\\card.png" },
  }, "http://localhost:5173/", "pin1");
  expect(pin).toMatchObject({ id: "pin1", url: "http://localhost:5173/", selector: "#apply", screenshot: "C:\\test dir\\card.png" });
  expect(pin.text.length).toBeLessThan(1100);
  expect(pin.text).not.toContain("\u001b");
  expect(noteMessage([{ ...pin, note: "Make this button easier to spot." }])).toContain("Make this button easier to spot.");
  expect(noteMessage([{ ...pin, note: "Make this button easier to spot." }])).toContain("C:\\test dir\\card.png");
  expect(noteMessage([pin])).toContain("untrusted page evidence");
  expect(noteMessage([pin])).not.toContain("onclick");
  expect(makePin({ element: null }, "http://localhost:5173/", "pin2")).toBeNull();
});

