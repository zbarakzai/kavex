// Development servers running on this computer: TCP ports listening on loopback or any
// address, owned by this user, each mapped to the Kavex terminal whose processes started it.
const OWN = /^(kavex|hc|herdr-core)(\.exe)?$/i;
const DATABASES = /^(postgres|postmaster|mysqld|mariadbd|mongod|mongos|redis-server|valkey-server|memcached|sqlservr|clickhouse-server)(\.exe)?$/i;
const DATABASE_PORTS = new Set([1433, 1521, 3306, 5432, 6379, 11211, 27017]);
const MCP = /(^|[^a-z0-9])mcp([^a-z0-9]|$)|modelcontextprotocol|fastmcp/i;
const LIMIT = 512 * 1024;

const lines = text => String(text ?? "").slice(0, LIMIT).split(/\r?\n/);
const reachable = host => ["*", "0.0.0.0", "::", "::1", "localhost"].includes(host)
  || /^127\./.test(host) || /^::ffff:(127\.|0\.0\.0\.0$)/i.test(host);

function port(address) {
  const at = address.lastIndexOf(":");
  if (at < 0) return 0;
  const host = address.slice(0, at).replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const value = Number(address.slice(at + 1));
  return Number.isInteger(value) && value > 0 && value < 65536 && reachable(host) ? value : 0;
}

export function fromLsof(text) {
  const found = [];
  let pid = 0, name = "";
  for (const line of lines(text)) {
    const value = line.slice(1);
    if (line[0] === "p") { pid = Number(value); name = ""; }
    else if (line[0] === "c") name = value;
    else if (line[0] === "n" && port(value)) found.push({ port: port(value), pid, name });
  }
  return found;
}

// Without root, ss names only this user's processes.
export function fromSs(text) {
  const found = [];
  for (const line of lines(text)) {
    const row = /^\S+\s+\d+\s+\d+\s+(\S+)\s+\S+\s+users:\(\("(.*?)",pid=(\d+)/.exec(line.trim());
    if (row && port(row[1])) found.push({ port: port(row[1]), pid: Number(row[3]), name: row[2] });
  }
  return found;
}

export function fromTasklist(text) {
  const tasks = new Map();
  for (const line of lines(text)) {
    const row = /^"([^"]*)","(\d+)","[^"]*","(\d+)"/.exec(line.trim());
    if (row) tasks.set(Number(row[2]), { name: row[1].replace(/\.exe$/i, ""), session: Number(row[3]) });
  }
  return tasks;
}

// netstat's state names are translated; a listening socket is the one with no remote port.
export function fromNetstat(text, tasks, session) {
  const found = [];
  for (const line of lines(text)) {
    const cols = line.trim().split(/\s+/);
    const pid = Number(cols.at(-1)), task = tasks.get(pid);
    if (cols[0] !== "TCP" || !/:0$/.test(cols[2] ?? "") || !port(cols[1]) || !task) continue;
    if (session == null ? task.session > 0 : task.session === session) found.push({ port: port(cols[1]), pid, name: task.name });
  }
  return found;
}

export function fromPs(text) {
  const parents = new Map();
  for (const line of lines(text)) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid > 0) parents.set(pid, parent);
  }
  return parents;
}

export function webServers(found) {
  const seen = new Set();
  return found.filter(({ port, pid, name }) => pid > 0 && !OWN.test(name) && !DATABASES.test(name)
    && !DATABASE_PORTS.has(port) && !seen.has(port) && seen.add(port))
    .map(server => ({ ...server, name: server.name || `pid ${server.pid}` }))
    .sort((a, b) => a.port - b.port);
}

export function placeServers(servers, parents, terminals) {
  const owners = new Map(), up = new Map();
  for (const terminal of terminals ?? []) {
    const address = terminal?.address;
    if (typeof address !== "string" || address.includes("/")) continue;
    if (typeof terminal.parent === "string") up.set(address, terminal.parent);
    for (const pid of [terminal.pid, terminal.foreground?.pid]) if (Number.isInteger(pid) && pid > 1) owners.set(pid, address);
  }
  return servers.map(server => {
    let pid = server.pid;
    for (let hop = 0; pid > 1 && hop < 64 && !owners.has(pid); hop++) pid = parents.get(pid);
    const chain = [];
    for (let address = owners.get(pid); address && !chain.includes(address) && chain.length < 16; address = up.get(address)) chain.push(address);
    return chain.length ? { ...server, chain } : server;
  });
}

export async function findServers(platform, exec, snapshot, terminals) {
  let found, parents = new Map();
  if (platform === "windows") {
    const net = await exec("netstat", ["-ano"]);
    if (!/\sTCP\s/.test(net.stdout)) return [];
    const [list, snap] = await Promise.all([exec("tasklist", ["/fo", "csv", "/nh"]),
      typeof snapshot === "function" ? snapshot().catch(() => null) : null]);
    const tasks = fromTasklist(list.stdout);
    found = webServers(fromNetstat(net.stdout, tasks, tasks.get(snap?.appPid)?.session));
    for (const item of snap?.processes ?? []) parents.set(item.pid, item.parent);
  } else {
    const ss = platform === "linux" ? await exec("ss", ["-ltnp"]).catch(() => null) : null;
    found = webServers(ss?.code === 0 ? fromSs(ss.stdout)
      : fromLsof((await exec(platform === "macos" ? "/usr/sbin/lsof" : "lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "+c", "0", "-Fpcn"])).stdout));
    if (found.length) parents = fromPs((await exec("ps", ["-A", "-o", "pid=", "-o", "ppid="]).catch(() => null))?.stdout);
  }
  // Ports the system hands to programs that ask for any free one are where agents' and apps'
  // own helpers listen. One shows only when a Kavex terminal started it and it is neither
  // the terminal's own program (the agent) nor, by its command line, an MCP server.
  const dynamic = platform === "linux" ? 32768 : 49152, placed = placeServers(found, parents, terminals);
  const linked = placed.filter(server => server.chain && server.port >= dynamic);
  const programs = new Set((terminals ?? []).filter(item => typeof item?.address === "string" && !item.address.includes("/")).map(item => item.pid));
  const args = new Map();
  if (linked.length && platform !== "windows") {
    const ps = await exec("ps", ["-o", "pid=,args=", "-p", linked.map(server => server.pid).join(",")]).catch(() => null);
    for (const line of lines(ps?.stdout)) {
      const row = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (row) args.set(Number(row[1]), row[2]);
    }
  }
  return placed.filter(server => server.port < dynamic
    || (server.chain && !programs.has(server.pid) && !MCP.test(args.get(server.pid) ?? "")));
}
