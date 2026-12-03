// `codex app-server proxy` tunnels the control socket, including the HTTP
// upgrade and WebSocket framing, through its stdin/stdout.
const { createHash, randomBytes } = require("node:crypto");
const { EventEmitter } = require("node:events");

const guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const maxMessage = 32 * 1024 * 1024;

function frame(opcode, payload) {
  const size = payload.length;
  const width = size < 126 ? 0 : size < 65536 ? 2 : 8;
  const bytes = Buffer.allocUnsafe(2 + width + 4 + size);
  bytes[0] = 0x80 | opcode;
  bytes[1] = 0x80 | (width === 0 ? size : width === 2 ? 126 : 127);
  if (width === 2) bytes.writeUInt16BE(size, 2);
  if (width === 8) bytes.writeBigUInt64BE(BigInt(size), 2);
  const mask = randomBytes(4);
  mask.copy(bytes, 2 + width);
  for (let i = 0; i < size; i++) bytes[6 + width + i] = payload[i] ^ mask[i % 4];
  return bytes;
}

function proxyWebSocket(proxy) {
  const socket = new EventEmitter();
  const key = randomBytes(16).toString("base64");
  const accept = createHash("sha1").update(key + guid).digest("base64");
  let ready = false, closed = false, buffer = Buffer.alloc(0), fragments = [], fragmentBytes = 0;
  const end = () => {
    if (closed) return;
    closed = true;
    proxy.stdin.destroy();
    proxy.kill(); // Only the owned proxy, never the Codex daemon.
    socket.emit("close");
  };
  socket.close = end;
  socket.send = (json) => {
    if (!ready || closed) throw new Error("Codex proxy is not connected");
    proxy.stdin.write(frame(1, Buffer.from(json)));
  };
  proxy.on("error", end);
  proxy.on("close", end);
  proxy.stdin.on("error", end);
  proxy.stdout.on("error", end);
  proxy.stdout.on("end", end);
  proxy.stdout.on("data", (bytes) => {
    if (closed) return;
    buffer = buffer.length ? Buffer.concat([buffer, bytes]) : bytes;
    if (!ready) {
      const headEnd = buffer.indexOf("\r\n\r\n");
      if (headEnd < 0) { if (buffer.length > 8192) end(); return; }
      const [status, ...headers] = buffer.toString("ascii", 0, headEnd).split("\r\n");
      if (!/^HTTP\/1\.1 101(?: |$)/.test(status) || !headers.some(line => /^sec-websocket-accept:/i.test(line)
        && line.slice(line.indexOf(":") + 1).trim() === accept)) return end();
      buffer = buffer.subarray(headEnd + 4);
      ready = true;
      socket.emit("open");
    }
    while (!closed && buffer.length >= 2) {
      const first = buffer[0], opcode = first & 15, fin = Boolean(first & 128);
      const length = buffer[1] & 127;
      const width = length < 126 ? 0 : length === 126 ? 2 : 8;
      if ((first & 112) || (buffer[1] & 128)) return end();
      if (buffer.length < 2 + width) return;
      const size = width === 0 ? length : width === 2 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
      if (size > maxMessage || (opcode >= 8 && (!fin || size > 125))) return end();
      if (buffer.length < 2 + width + size) return;
      const part = buffer.subarray(2 + width, 2 + width + size);
      buffer = buffer.subarray(2 + width + size);
      if (opcode === 8) return end();
      if (opcode === 9) { proxy.stdin.write(frame(10, part)); continue; }
      if (opcode === 10) continue;
      if (opcode === 1 ? fragments.length : opcode !== 0 || !fragments.length) return end();
      fragments.push(part);
      fragmentBytes += size;
      if (fragmentBytes > maxMessage) return end();
      if (!fin) continue;
      const text = (fragments.length === 1 ? part : Buffer.concat(fragments, fragmentBytes)).toString("utf8");
      fragments = [];
      fragmentBytes = 0;
      socket.emit("message", text);
    }
  });
  socket.connect = () => proxy.stdin.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`);
  return socket;
}

module.exports = { proxyWebSocket };
