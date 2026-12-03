const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { mkdtemp, rm, truncate, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const { deliverCodex } = require("../defaults/mods/browser/codex-delivery.cjs");
const { proxyWebSocket } = require("../defaults/mods/browser/proxy-websocket.cjs");

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAOSURBVBhXY/jPwABC/wEP+QP98+IdQAAAAABJRU5ErkJggg==", "base64");
const secondPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAANSURBVBhXY2BoYPgPAAKEAYDVwPBdAAAAAElFTkSuQmCC", "base64");
const threadId = "741e1695-03df-4c12-9f82-e5e44e11d621";

async function fixture(t, mode = "idle") {
  const dir = await mkdtemp(join(tmpdir(), "kavex-browser-delivery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "evidence with spaces.png");
  const second = join(dir, "second.png");
  const sessionFile = join(dir, "session.jsonl");
  await writeFile(file, png);
  await writeFile(second, secondPng);
  const log = [];
  const proxy = () => {
    const client = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    let upgraded = false;
    client.kill = () => client.stdout.end();
    client.stdin.on("data", (bytes) => {
      if (!upgraded) {
        assert.match(bytes.toString(), /^GET \/ HTTP\/1\.1\r\n/);
        const key = bytes.toString().match(/Sec-WebSocket-Key: (.+)\r\n/)[1];
        const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        upgraded = true;
        return queueMicrotask(() => {
          client.stdout.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n");
          client.stdout.write(`Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        });
      }
      assert.equal(bytes[0], 0x81);
      assert.ok(bytes[1] & 128, "client WebSocket frames must be masked");
      const marker = bytes[1] & 127;
      const header = marker < 126 ? 2 : marker === 126 ? 4 : 10;
      const body = bytes.subarray(header + 4);
      for (let i = 0; i < body.length; i++) body[i] ^= bytes[header + i % 4];
      const r = JSON.parse(body);
      log.push(r);
      if (r.id === undefined) return;
      const respond = (result) => queueMicrotask(() => {
        const msg = Buffer.from(JSON.stringify({ id: r.id, result }));
        const header = msg.length < 126 ? Buffer.from([0x81, msg.length]) : Buffer.from([0x81, 126, msg.length >> 8, msg.length & 255]);
        client.stdout.write(header);
        client.stdout.write(msg);
      });
      if (r.method === "initialize") return respond({});
      if (r.method === "thread/read") return respond({ thread: { id: threadId, path: sessionFile, status: { type: mode === "disconnect" ? "idle" : mode } } });
      if (r.method === "turn/start") {
        if (mode === "disconnect") return queueMicrotask(() => client.emit("close"));
        return respond({ turn: { id: "mock-turn", status: "inProgress" } });
      }
      throw new Error(`Unexpected RPC ${r.method}`);
    });
    return proxyWebSocket(client);
  };
  const input = { threadId, sessionFile, evidenceDir: dir, images: [file, second], text: "1. First note.\n2. Second note." };
  return { proxy, input, log };
}

test("a single turn request carries both actual PNG payloads to the already loaded thread", async (t) => {
  const { input, proxy, log } = await fixture(t);
  const { noteMessage, screenshotPaths } = await import("../defaults/mods/browser/state.js");
  const notes = [
    { id: "first", number: 3, tag: "p", note: "First note.", groupScreenshot: input.images[0] },
    { id: "second", number: 9, tag: "button", note: "Second note.", groupScreenshot: input.images[1] },
  ];
  input.text = noteMessage(notes, { screenshots: "inline" });
  input.images = screenshotPaths(notes);
  assert.deepEqual(await deliverCodex(input, proxy), { status: "sent" });
  assert.deepEqual(log.map(r => r.method), ["initialize", "initialized", "thread/read", "turn/start"]);
  const { params } = log.at(-1);
  assert.equal(params.threadId, threadId);
  assert.deepEqual(params.input[0], { type: "text", text: input.text });
  assert.match(params.input[0].text, /^3\. First note\.\n\n```browser_element[\s\S]+?```\n\nScreenshot 1 is attached\./);
  assert.match(params.input[0].text, /\n\n9\. Second note\.\n\n```browser_element[\s\S]+?```\n\nScreenshot 2 is attached\./);
  assert.ok(input.images.every(path => !params.input[0].text.includes(path)));
  assert.equal(params.input.length, 3);
  for (const [index, content] of params.input.slice(1).entries()) {
    assert.equal(content.type, "image");
    assert.deepEqual(Buffer.from(content.url.split(",")[1], "base64"), [png, secondPng][index]);
  }
});

test("an unloaded thread is never started or resumed", async (t) => {
  const { input, proxy, log } = await fixture(t, "notLoaded");
  assert.deepEqual(await deliverCodex(input, proxy), { status: "unavailable" });
  assert.equal(log.at(-1).method, "thread/read");
});

test("a dropped proxy after the turn request has unknown delivery and is not retried", async (t) => {
  const { input, proxy, log } = await fixture(t, "disconnect");
  assert.deepEqual(await deliverCodex(input, proxy), { status: "uncertain" });
  assert.equal(log.filter(r => r.method === "turn/start").length, 1);
});

test("invalid screenshot evidence is rejected before any turn request", async (t) => {
  const { input, proxy } = await fixture(t);
  await writeFile(input.images[1], "not a PNG");
  let launched = false;
  const result = await deliverCodex(input, () => { launched = true; return proxy(); });
  assert.equal(result.status, "not-sent");
  assert.match(result.reason, /screenshot/i);
  assert.equal(launched, false);
});

test("an oversized local PNG is rejected before the proxy can dispatch a turn", async (t) => {
  const { input, proxy, log } = await fixture(t);
  await truncate(input.images[1], 6 * 1024 * 1024 + 1);
  let launched = false;
  const result = await deliverCodex(input, () => { launched = true; return proxy(); });
  assert.equal(result.status, "not-sent");
  assert.equal(launched, false);
  assert.deepEqual(log, []);
});
