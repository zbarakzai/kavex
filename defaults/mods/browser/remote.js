// Previews of servers on another machine. In a space there, localhost is that machine:
// herdr-core forwards its loopback port to this computer (`hc forward`). Each Browser opens one
// forward per machine and port, shared by its tabs, and closes it when no tab holds it.
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// A loopback HTTP(S) address: the host and port to forward, and the authority shown.
export function loopbackTarget(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  if (!/^https?:$/.test(parsed.protocol) || !LOOPBACK.has(host)) return null;
  return { host: host.replace(/^\[|\]$/g, ""), port: Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80), authority: parsed.host };
}

// Remote space ids carry their machine as a prefix, so a space still loading is placed too.
export function machineOf(spaceId, spaces) {
  const space = spaces.find(item => item.id === spaceId);
  if (space) return space.machine ?? null;
  const at = String(spaceId ?? "").indexOf("/");
  return at > 0 ? spaceId.slice(0, at) : null;
}

const reply = result => {
  for (const text of [result?.stdout, result?.stderr]) {
    try { return JSON.parse(text); } catch {}
  }
  return null;
};

export class Forwards {
  constructor(hc) {
    this.hc = typeof hc === "function" ? hc : async () => ({ code: 127, stdout: "", stderr: "" });
    this.open = new Map();
    this.hosts = new Map();
    this.supported = undefined;
  }

  get size() { return this.open.size; }

  // Asked once; hc 0.1.23 has no `forward` and exits 2.
  check() {
    this.support ??= this.hc(["forward", "ls", "--json"]).then(result => result?.code === 0, () => false)
      .then(ok => (this.supported = ok));
    return this.support;
  }

  // Try again asks again, in case herdr-core was updated meanwhile.
  recheck() {
    if (this.supported === false) this.support = this.supported = undefined;
  }

  // Resolves with the shared forward, or null without `hc forward`.
  async acquire(tab, machine, target) {
    if (!(await this.check())) {
      this.loadHosts();
      return null;
    }
    const key = JSON.stringify([machine, target.host, target.port]);
    let entry = this.open.get(key);
    if (!entry) {
      entry = { machine, authority: target.authority, holders: new Set(), ready: this.start(machine, target) };
      this.open.set(key, entry);
      entry.ready.catch(() => { if (this.open.get(key) === entry) this.open.delete(key); });
    }
    entry.holders.add(tab);
    entry.port = (await entry.ready).port;
    return entry;
  }

  async start(machine, { host, port }) {
    const result = await this.hc(["forward", "open", "--on", machine, "--port", String(port),
      ...(host === "localhost" ? [] : ["--host", host]), "--json"]);
    const answer = reply(result), local = Number(/:(\d+)$/.exec(answer?.local ?? "")?.[1]);
    if (result?.code !== 0 || !answer?.id || !(local > 0 && local < 65536)) {
      throw new Error(answer?.error?.message || result?.stderr?.trim() || "herdr-core didn't open the forward.");
    }
    return { id: answer.id, port: local };
  }

  // A tab keeps every forward it used, as its history can go back to them.
  release(tab) {
    for (const [key, entry] of this.open) {
      if (entry.holders.delete(tab) && !entry.holders.size) this.shut(key, entry);
    }
  }

  closeAll() {
    for (const [key, entry] of this.open) this.shut(key, entry);
  }

  shut(key, entry) {
    this.open.delete(key);
    entry.ready.then(({ id }) => this.hc(["forward", "close", id, "--json"])).catch(() => {});
  }

  held(tab) {
    return [...this.open.values()].filter(entry => entry.port && entry.holders.has(tab));
  }

  // What the app tells agents, so they see and give the other machine's addresses.
  forwardsFor(tab) {
    return this.held(tab).map(({ machine, port, authority }) => ({ machine, port, remote: authority }));
  }

  // A forwarded page's address on its machine; null for any other page.
  remote(tab, url) {
    const target = this.open.size ? loopbackTarget(url) : null;
    const entry = target && this.held(tab).find(item => item.port === target.port);
    return entry ? { url: url.replace(target.authority, entry.authority), machine: entry.machine } : null;
  }

  // The ssh destinations of added machines, for the tunnel tip shown without `hc forward`.
  loadHosts() {
    this.hostList ??= this.hc(["machine", "ls", "--json"]).then(result => {
      for (const item of reply(result)?.machines ?? []) if (item?.name && item.target && !item.via) this.hosts.set(item.name, item.target);
    }).catch(() => {});
  }

  tunnel(machine, target) {
    const host = target.host.includes(":") ? `[${target.host}]` : target.host;
    return `ssh -L ${target.port}:${host}:${target.port} ${this.hosts.get(machine) ?? machine}`;
  }
}
