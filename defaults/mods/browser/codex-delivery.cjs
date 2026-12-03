// Run as a separate local process so the mod can use Codex's JSON-RPC proxy
// without a clipboard, an app-server launch, or writes to the terminal's stdin.
const { spawn } = require("node:child_process");
const { open, realpath } = require("node:fs/promises");
const { basename, dirname, isAbsolute, normalize } = require("node:path");
const { proxyWebSocket } = require("./proxy-websocket.cjs");

const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const imageLimit = 6 * 1024 * 1024;
const totalLimit = 16 * 1024 * 1024;
const unprefix = (path) => path.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, "");
const samePath = (a, b) => typeof a === "string" && typeof b === "string"
  && (process.platform === "win32" ? normalize(unprefix(a)).toLowerCase() === normalize(unprefix(b)).toLowerCase() : normalize(a) === normalize(b));

async function imageInputs(images, evidenceDir) {
  const root = await realpath(evidenceDir);
  const items = [];
  let total = 0;
  for (const path of images) {
    if (!isAbsolute(path) || !/\.png$/i.test(path)) throw new Error("Screenshot not in the local Browser evidence folder.");
    const source = await realpath(path);
    if (!samePath(dirname(source), root)) throw new Error("Screenshot not in the local Browser evidence folder.");
    const handle = await open(source, "r");
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.size < 24 || metadata.size > imageLimit || total + metadata.size > totalLimit) {
        throw new Error("Screenshot evidence is too large or invalid. Recapture it or send fewer images.");
      }
      const bytes = Buffer.alloc(metadata.size);
      const { bytesRead } = await handle.read(bytes, { length: metadata.size });
      if (bytesRead !== bytes.length || !bytes.subarray(0, 8).equals(pngMagic) || bytes.toString("ascii", 12, 16) !== "IHDR") {
        throw new Error("A screenshot is no longer a readable PNG. Recapture it before sending.");
      }
      total += bytes.length;
      items.push({ type: "image", url: "data:image/png;base64," + bytes.toString("base64") });
    } finally { await handle.close(); }
  }
  return items;
}

function openProxy({ executable, launcher, codexHome }) {
  // Use a native Codex binary, never execute a shell shim with evidence as
  // arguments. The npm launcher runs a native Codex process in the terminal.
  const name = basename(executable ?? "").toLowerCase();
  const npm = isAbsolute(launcher ?? "") && /[\\/]node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(launcher);
  const command = npm ? (isAbsolute(executable ?? "") && /^node(?:\.exe)?$/.test(name) ? executable : process.execPath)
    : isAbsolute(executable ?? "") && (name === "codex" || name === "codex.exe")
      ? executable : process.platform === "win32" ? "codex.exe" : "codex";
  return proxyWebSocket(spawn(command, [...(npm ? [launcher] : []), "app-server", "proxy"], {
    env: { ...process.env, CODEX_HOME: codexHome }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  }));
}

async function deliverCodex(request, launch = openProxy) {
  const { text, images, threadId, sessionFile, evidenceDir } = request;
  let attachments;
  try {
    if (!text || !images?.length) return { status: "unavailable" };
    attachments = await imageInputs(images, evidenceDir);
  } catch {
    return { status: "not-sent", reason: "A local screenshot is unreadable or too large. Recapture it or send fewer images. Your notes were kept." };
  }
  let socket;
  try { socket = launch(request); } catch { return { status: "unavailable" }; }
  return new Promise((resolve) => {
    let stage = 0, complete = false;
    const timeout = setTimeout(() => disconnected(), 15_000);
    function finish(answer) {
      if (complete) return;
      complete = true;
      clearTimeout(timeout);
      socket.close();
      resolve(answer);
    }
    function disconnected() {
      finish({ status: stage === 3 ? "uncertain" : "unavailable" });
    }
    function send(method, params, id) {
      try { socket.send(JSON.stringify({ method, params, ...(id === undefined ? {} : { id }) })); }
      catch { disconnected(); }
    }
    socket.on("close", disconnected);
    socket.on("open", () => {
      stage = 1;
      send("initialize", { clientInfo: { name: "kavex_browser", title: "Kavex Browser", version: "1" } }, stage);
    });
    socket.on("message", (line) => {
      if (complete) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id !== stage || !Object.hasOwn(message, "id")) return;
      if (message.error) return disconnected();
      if (stage === 1) {
        send("initialized", {});
        stage = 2;
        send("thread/read", { threadId }, stage);
      } else if (stage === 2) {
        const thread = message.result?.thread;
        if (!thread || thread.id !== threadId || thread.status?.type === "notLoaded" || !samePath(thread.path, sessionFile)) return disconnected();
        if (thread.status?.type !== "idle") return finish({ status: "not-sent", reason: "The bound Codex thread is not idle. Your notes were kept." });
        // This is the only side-effecting request. A lost reply must never
        // fall through to hc send or reconnect and start another turn.
        stage = 3;
        send("turn/start", { threadId, input: [{ type: "text", text }, ...attachments] }, stage);
      } else if (stage === 3) {
        finish({ status: message.result?.turn?.id ? "sent" : "uncertain" });
      }
    });
    try { socket.connect(); } catch { disconnected(); }
  });
}

if (require.main === module) {
  Promise.resolve().then(() => deliverCodex(JSON.parse(process.argv[2])))
    .then(answer => console.log(JSON.stringify(answer)), () => console.log('{"status":"uncertain"}'));
}

module.exports = { deliverCodex };
