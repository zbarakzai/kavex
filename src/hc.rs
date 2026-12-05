//! One framed connection to herdr-core through `hc connect`: JSON-RPC on
//! channel 0, terminal byte streams on their own channels.

use anyhow::{Context as _, Result, anyhow, bail};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const HEADER: usize = 9;
pub const DATA: u8 = 0;
pub const CREDIT: u8 = 1;
pub const CLOSE: u8 = 2;
pub const RESIZE: u8 = 3;
pub const FOCUS: u8 = 4;
pub const FACTS: u8 = 5;

pub enum Stream {
    Data(Vec<u8>),
    /// The core ended the stream; the payload says why (e.g. the program exited).
    Closed(Value),
    /// The connection to the core dropped. The program is most likely still
    /// running (cores restart and their programs survive), so reattach later.
    Lost,
}

/// Event streams are lines; DATA frame boundaries can fall anywhere in a line.
#[derive(Default)]
pub struct EventLines {
    pending: Vec<u8>,
    /// The last event applied: older ones were in the snapshot.
    seq: u64,
    /// Every terminal the stream describes, in its order (schema/README.md, Events).
    terminals: Vec<Value>,
    local_work: crate::awake::LocalWork,
}

/// What a push changed.
#[derive(Default)]
pub struct Pushed {
    /// A layout document changed, or events were missed: read them again.
    pub docs: bool,
    pub terminals: bool,
}

impl EventLines {
    /// From `events.subscribe`'s reply: its `seq` and `terminals`.
    pub fn new(snapshot: &Value) -> Self {
        let terminals = snapshot["terminals"].as_array().cloned().unwrap_or_default();
        EventLines { seq: snapshot["seq"].as_u64().unwrap_or(0), terminals, ..Self::default() }
    }

    pub fn local_agents_working(&mut self, now: std::time::Instant) -> bool {
        self.local_work.working(now)
    }

    /// The live terminals, as `terminal.list` puts them.
    pub fn live(&self) -> Value {
        let live: Vec<&Value> = self.terminals.iter().filter(|t| t["state"] == "live").collect();
        json!({ "terminals": live })
    }

    pub fn push(&mut self, bytes: &[u8]) -> Pushed {
        self.pending.extend_from_slice(bytes);
        let mut consumed = 0;
        let mut pushed = Pushed::default();
        let lines: Vec<Value> = self
            .pending
            .iter()
            .enumerate()
            .filter(|(_, b)| **b == b'\n')
            .map(|(i, _)| {
                let line = serde_json::from_slice::<Value>(&self.pending[consumed..i]).unwrap_or_default();
                consumed = i + 1;
                line
            })
            .collect();
        self.pending.drain(..consumed);
        for line in lines {
            let p = &line["params"];
            match line["method"].as_str() {
                Some("missed") => {
                    self.terminals = p["terminals"].as_array().cloned().unwrap_or_default();
                    let seq = p["seq"].as_u64();
                    // Remote layout refreshes also send this message at the current sequence.
                    // Only an actual event gap invalidates our live observations.
                    if seq != Some(self.seq) {
                        self.local_work.clear();
                    }
                    self.seq = seq.unwrap_or(self.seq);
                    pushed.docs = true;
                    pushed.terminals = true;
                }
                Some("event") if p["seq"].as_u64().is_none_or(|s| s > self.seq) => {
                    self.seq = p["seq"].as_u64().unwrap_or(self.seq);
                    if p["type"] == "doc" {
                        pushed.docs = true;
                    } else {
                        pushed.terminals |= self.apply(p);
                    }
                }
                _ => {}
            }
        }
        pushed
    }

    /// One event's change to the terminal it names (schema/README.md, Events).
    fn apply(&mut self, p: &Value) -> bool {
        let (kind, address, data) = (p["type"].as_str().unwrap_or_default(), &p["terminal"], &p["data"]);
        let at = self.terminals.iter().position(|t| &t["address"] == address);
        let name = address.as_str().unwrap_or_default();
        if matches!(kind, "created" | "finished" | "removed" | "lost" | "restarted") {
            self.local_work.observe(kind, name, false, std::time::Instant::now());
        }
        let whole = match kind {
            "created" | "restarted" => Some(data),
            "labels" => data.get("record"),
            _ => None,
        };
        if let Some(record) = whole {
            match at {
                Some(i) => self.terminals[i] = record.clone(),
                None => self.terminals.push(record.clone()),
            }
            return true;
        }
        let Some(i) = at else { return false };
        if kind == "removed" {
            self.terminals.remove(i);
            return true;
        }
        let t = &mut self.terminals[i];
        if kind == "status" {
            let status = &data["status"];
            let working = status["state"] == "working" || status == "working";
            // Child records can change without refreshing an inherited root status.
            if !working || *status != t["status"] || data["records"] == t["records"] {
                self.local_work.observe(kind, name, working, std::time::Instant::now());
            }
        }
        let mut set = |keys: &[&str]| keys.iter().for_each(|k| t[*k] = data[*k].clone());
        match kind {
            "finished" | "lost" => {
                set(&["reason", "exit_code", "signal", "finished_ms"]);
                t["state"] = if kind == "lost" { "live" } else { "finished" }.into();
                if kind == "lost" {
                    t["pid"] = Value::Null;
                }
                t.as_object_mut().map(|r| r.remove("foreground"));
            }
            "status" => set(&["status", "records", "reported"]),
            "turn" => set(&["turn"]),
            "title" => set(&["title"]),
            "labels" => set(&["labels"]),
            "keep" => set(&["keep"]),
            "size" => set(&["cols", "rows"]),
            "foreground" => t["foreground"] = data.clone(),
            _ => return false,
        }
        true
    }
}

/// A call waiting for its reply. One that opens a stream (attach, subscribe)
/// brings the stream's sender, put in place as the reply is read.
struct Waiting {
    reply: mpsc::Sender<Result<Value, Value>>,
    stream: Option<async_channel::Sender<Stream>>,
}

#[derive(Default)]
struct Routes {
    closed: bool,
    replies: HashMap<u64, Waiting>,
    streams: HashMap<u32, async_channel::Sender<Stream>>,
    /// Frames for a channel no stream has, kept only while a call that opens
    /// one waits: an event stream can start before its reply. Otherwise
    /// they're a detached stream's last frames, and dropped.
    early: HashMap<u32, Vec<Stream>>,
}

impl Routes {
    /// One frame from the core. Returns a channel whose reader is gone without
    /// detaching (a pane replaced while it attached): the core must close it.
    #[cfg(test)]
    fn route(&mut self, channel: u32, kind: u8, payload: Vec<u8>) -> Option<u32> {
        if channel == 0 {
            let msg = serde_json::from_slice::<Value>(&payload).ok()?;
            return self.route_rpc(msg);
        }
        let item = match kind {
            DATA => Stream::Data(payload),
            CLOSE => Stream::Closed(serde_json::from_slice(&payload).unwrap_or(Value::Null)),
            _ => return None,
        };
        self.route_stream(channel, item)
    }

    fn route_rpc(&mut self, mut msg: Value) -> Option<u32> {
        let waiting = self.replies.remove(&msg.get("id").and_then(Value::as_u64)?)?;
        let reply = match msg.get_mut("error") {
            Some(e) => Err(e.take()),
            None => Ok(msg.get_mut("result").map(Value::take).unwrap_or(Value::Null)),
        };
        if let (Some(tx), Ok(result)) = (waiting.stream, &reply)
            && let Some(opened) = result.get("channel").and_then(Value::as_u64)
        {
            let opened = opened as u32;
            for item in self.early.remove(&opened).unwrap_or_default() {
                let _ = tx.try_send(item);
            }
            self.streams.insert(opened, tx);
        }
        if !self.opening() {
            self.early.clear();
        }
        let _ = waiting.reply.send(reply);
        None
    }

    fn route_stream(&mut self, channel: u32, item: Stream) -> Option<u32> {
        let closing = matches!(item, Stream::Closed(_));
        let Some(tx) = self.streams.get(&channel) else {
            if self.opening() {
                self.early.entry(channel).or_default().push(item);
            }
            return None;
        };
        let unread = tx.try_send(item).is_err();
        if closing || unread {
            self.streams.remove(&channel);
        }
        (unread && !closing).then_some(channel)
    }

    /// A call that opens a stream is waiting for its reply.
    fn opening(&self) -> bool {
        self.replies.values().any(|w| w.stream.is_some())
    }
}

/// The supported core API generation; a generation change requires a matching app update.
pub const GENERATION: u64 = 1;
/// What the app calls on the core: a core without one of them can't run it.
pub const USES: &[&str] = &["terminal.run", "terminal.list", "terminal.kill", "terminal.label", "terminal.attach", "terminal.keep", "doc.get", "doc.set", "events.subscribe"];

#[derive(Debug)]
pub struct RpcError(pub Value);

impl RpcError {
    pub fn kind(&self) -> Option<&str> { self.0.pointer("/data/kind").and_then(Value::as_str) }
}
impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0.get("message").and_then(Value::as_str).unwrap_or("core call failed"))?;
        if let Some(hint) = self.0.pointer("/data/hint").and_then(Value::as_str) { write!(f, " ({hint})")?; }
        Ok(())
    }
}
impl std::error::Error for RpcError {}

pub fn error_kind(error: &anyhow::Error) -> Option<&str> {
    error.downcast_ref::<RpcError>().and_then(RpcError::kind)
}

/// Why a running core can't serve this app.
#[derive(Debug, Clone, PartialEq)]
pub enum Mismatch {
    /// Older than the oldest core this app works with: update the core.
    TooOld { have: String, need: String },
    /// A newer generation than this app speaks: update the app.
    Newer { generation: u64 },
    /// It lacks methods the app calls (an unusual build): update the core.
    Missing(Vec<String>),
}

/// The oldest core this app works with (distribution/core-version).
pub fn core_min() -> &'static str {
    include_str!("../distribution/core-version").trim()
}

fn semver(v: &str) -> (u64, u64, u64) {
    let mut p = v.trim().trim_start_matches("hc ").split(['.', '-']).map(|n| n.parse::<u64>().unwrap_or(0));
    (p.next().unwrap_or(0), p.next().unwrap_or(0), p.next().unwrap_or(0))
}

/// Whether a core's hello says it can serve this app.
pub fn check(hello: &Value) -> Result<(), Mismatch> {
    let generation = hello.get("generation").and_then(Value::as_u64).unwrap_or(0);
    if generation > GENERATION {
        return Err(Mismatch::Newer { generation });
    }
    let have = hello.get("version").and_then(Value::as_str).unwrap_or("0.0.0").to_owned();
    if generation < GENERATION || semver(&have) < semver(core_min()) {
        return Err(Mismatch::TooOld { have, need: core_min().to_owned() });
    }
    let methods: Vec<&str> = hello.get("methods").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
    let missing: Vec<String> = USES.iter().filter(|m| !methods.contains(m)).map(|m| m.to_string()).collect();
    if missing.is_empty() { Ok(()) } else { Err(Mismatch::Missing(missing)) }
}

pub struct Core {
    /// What the core said when we connected (generation, version, methods).
    pub hello: Value,
    /// Frames for the writer thread: a core that stops reading never blocks the caller (the UI).
    writer: mpsc::Sender<Vec<u8>>,
    routes: Arc<Mutex<Routes>>,
    next_id: AtomicU64,
    child: Mutex<Child>,
    /// Closes when the connection to the core drops.
    lost: async_channel::Receiver<()>,
}

pub struct Attached {
    pub channel: u32,
    pub stream: async_channel::Receiver<Stream>,
    pub terminal: Value,
}

fn encode(channel: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + payload.len());
    out.extend_from_slice(&channel.to_le_bytes());
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

fn read_frame(r: &mut impl Read) -> Option<(u32, u8, Vec<u8>)> {
    let mut h = [0u8; HEADER];
    r.read_exact(&mut h).ok()?;
    let channel = u32::from_le_bytes(h[0..4].try_into().unwrap());
    let len = u32::from_le_bytes(h[5..9].try_into().unwrap()) as usize;
    let mut payload = vec![0; len];
    r.read_exact(&mut payload).ok()?;
    Some((channel, h[4], payload))
}

impl Core {
    /// Connects to the user's core (starting it if needed) and switches to framed mode.
    pub fn connect() -> Result<Arc<Core>> {
        Self::connect_with(&crate::core_bin::path())
    }

    pub fn connect_with(bin: &std::path::Path) -> Result<Arc<Core>> {
        let mut child = crate::spawn::command(bin)
            .arg("connect")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .context("cannot run `hc connect`: is herdr-core installed?")?;
        let mut stdin = child.stdin.take().unwrap();
        let mut reader = BufReader::with_capacity(256 * 1024, child.stdout.take().unwrap());
        stdin.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"hello\",\"params\":{\"framed\":true}}\n")?;
        let mut line = String::new();
        reader.read_line(&mut line)?;
        let hello: Value = serde_json::from_str(&line).context("bad hello reply from core")?;
        if let Some(err) = hello.get("error") {
            bail!("core refused hello: {err}");
        }

        let (writer, frames) = mpsc::channel::<Vec<u8>>();
        std::thread::Builder::new().name("hc-writer".into()).spawn(move || {
            let mut stdin = BufWriter::with_capacity(64 * 1024, stdin);
            while let Ok(frame) = frames.recv() {
                if stdin.write_all(&frame).is_err() {
                    break;
                }
                while let Ok(more) = frames.try_recv() {
                    if stdin.write_all(&more).is_err() {
                        return;
                    }
                }
                if stdin.flush().is_err() {
                    break;
                }
            }
        })?;

        let routes = Arc::new(Mutex::new(Routes::default()));
        let (lost_tx, lost) = async_channel::bounded::<()>(1);
        let to_core = writer.clone();
        let core = Arc::new(Core {
            hello: hello.get("result").cloned().unwrap_or(Value::Null),
            writer,
            routes: routes.clone(),
            next_id: AtomicU64::new(1),
            child: Mutex::new(child),
            lost,
        });
        std::thread::Builder::new().name("hc-reader".into()).spawn(move || {
            let _lost_tx = lost_tx;
            while let Some((channel, kind, payload)) = read_frame(&mut reader) {
                // Parse JSON payloads outside the routes mutex so heavy RPCs never
                // stall terminal stream dispatch or concurrent requests.
                let unread = if channel == 0 {
                    serde_json::from_slice::<Value>(&payload)
                        .ok()
                        .and_then(|msg| routes.lock().unwrap().route_rpc(msg))
                } else {
                    let item = match kind {
                        DATA => Some(Stream::Data(payload)),
                        CLOSE => Some(Stream::Closed(serde_json::from_slice(&payload).unwrap_or(Value::Null))),
                        _ => None,
                    };
                    item.and_then(|item| routes.lock().unwrap().route_stream(channel, item))
                };
                if let Some(channel) = unread {
                    let _ = to_core.send(encode(channel, CLOSE, &[]));
                }
            }
            // The core went away: tell every pane, and fail calls still waiting.
            let mut r = routes.lock().unwrap();
            r.closed = true;
            for (_, tx) in r.streams.drain() {
                let _ = tx.try_send(Stream::Lost);
            }
            for (_, waiting) in r.replies.drain() {
                let _ = waiting.reply.send(Err(json!({"message": "lost the core"})));
            }
        })?;
        Ok(core)
    }

    /// Resolves once the connection to the core is gone.
    pub async fn closed(&self) {
        let _ = self.lost.recv().await;
    }

    pub fn send(&self, channel: u32, kind: u8, payload: &[u8]) {
        let _ = self.writer.send(encode(channel, kind, payload));
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.call_timeout(method, params, Duration::from_secs(10))
    }

    pub fn call_timeout(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        self.request(method, params, timeout, None)
    }

    /// A call that opens a stream: its frames go to `stream` from the reply on.
    fn open(&self, method: &str, params: Value) -> Result<(u32, async_channel::Receiver<Stream>, Value)> {
        let (tx, rx) = async_channel::unbounded();
        let result = self.request(method, params, Duration::from_secs(10), Some(tx))?;
        let channel = result["channel"].as_u64().ok_or_else(|| anyhow!("{method} returned no channel"))? as u32;
        Ok((channel, rx, result))
    }

    fn request(&self, method: &str, params: Value, timeout: Duration, stream: Option<async_channel::Sender<Stream>>) -> Result<Value> {
        let _span = crate::bench::rpc(method);
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        {
            let mut routes = self.routes.lock().unwrap();
            if routes.closed { bail!("{method}: lost the core"); }
            routes.replies.insert(id, Waiting { reply: tx, stream });
        }
        let req = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        self.send(0, DATA, req.to_string().as_bytes());
        match rx.recv_timeout(timeout) {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(anyhow::Error::new(RpcError(e)).context(method.to_owned())),
            Err(_) => {
                let mut routes = self.routes.lock().unwrap();
                routes.replies.remove(&id);
                if !routes.opening() {
                    routes.early.clear();
                }
                Err(anyhow!("{method}: no reply from core"))
            },
        }
    }

    /// Starts a program in a new core terminal and returns its address (`tN`).
    /// Starts a terminal, here or on another machine (`on`: its name in `hc machine ls`).
    pub(crate) fn run(&self, argv: Vec<String>, cwd: Option<String>, labels: Value, on: Option<&str>, env: &BTreeMap<String, String>) -> Result<String> {
        let r = self.call("terminal.run", terminal_run_params(argv, cwd, labels, on, env))?;
        r.get("address")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| anyhow!("terminal.run returned no address: {r}"))
    }

    /// One subscription includes local and forwarded remote events.
    /// The event stream, and its snapshot (`seq`, `terminals`) to apply it to.
    pub fn subscribe(&self) -> Result<(u32, async_channel::Receiver<Stream>, Value)> {
        let (channel, rx, result) = self.open("events.subscribe", json!({}))?;
        self.credit(channel, 1024 * 1024);
        Ok((channel, rx, result))
    }

    pub fn attach(&self, terminal: &str, cols: u16, rows: u16, display: Value) -> Result<Attached> {
        let (channel, stream, result) = self.open(
            "terminal.attach",
            json!({"terminal": terminal, "cols": cols, "rows": rows, "history": 2000, "display": display}),
        )?;
        Ok(Attached { channel, stream, terminal: result["terminal"].clone() })
    }

    pub fn input(&self, channel: u32, bytes: &[u8]) {
        if !bytes.is_empty() {
            crate::bench::mark_with("input", &[channel as u64, bytes.len() as u64]);
            self.send(channel, DATA, bytes);
        }
    }

    pub fn credit(&self, channel: u32, n: usize) {
        self.send(channel, CREDIT, &(n as u32).to_le_bytes());
    }

    pub fn resize(&self, channel: u32, cols: u16, rows: u16) {
        let mut p = cols.to_le_bytes().to_vec();
        p.extend(rows.to_le_bytes());
        self.send(channel, RESIZE, &p);
    }

    /// This viewer's display facts changed (colors, cell size): the core
    /// answers the program's queries with them.
    pub fn facts(&self, channel: u32, display: &Value) {
        self.send(channel, FACTS, display.to_string().as_bytes());
    }

    pub fn focus(&self, channel: u32, focused: bool) {
        self.send(channel, FOCUS, &[focused as u8]);
    }

    pub fn detach(&self, channel: u32) {
        self.routes.lock().unwrap().streams.remove(&channel);
        self.send(channel, CLOSE, &[]);
    }
}

fn terminal_run_params(argv: Vec<String>, cwd: Option<String>, labels: Value, on: Option<&str>, env: &BTreeMap<String, String>) -> Value {
    let mut env = env.clone();
    env.extend([("TERM".into(), "xterm-256color".into()), ("COLORTERM".into(), "truecolor".into()), ("TERM_PROGRAM".into(), "kavex".into())]);
    json!({"argv": argv, "cwd": cwd, "env": env, "labels": labels, "on": on, "keep": true})
}

impl Drop for Core {
    fn drop(&mut self) {
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_run_keeps_explicit_environment_and_existing_terminal_defaults() {
        let env = BTreeMap::from([("KAVEX_RECOVERY_ENROLLMENT_ID".into(), "abc".into())]);
        let params = terminal_run_params(vec!["shell".into(), "transient task".into()], None, json!({}), None, &env);
        assert_eq!(params["argv"], json!(["shell", "transient task"]));
        assert_eq!(params["env"], json!({
            "TERM": "xterm-256color", "COLORTERM": "truecolor", "TERM_PROGRAM": "kavex",
            "KAVEX_RECOVERY_ENROLLMENT_ID": "abc"
        }));
        assert_eq!(params["keep"], true);
    }

    #[test]
    fn the_event_stream_keeps_the_terminals_as_the_core_has_them() {
        let event = |seq: u64, kind: &str, t: &str, data: Value| {
            format!("{}\n", json!({"method": "event", "params": {"seq": seq, "type": kind, "terminal": t, "data": data}}))
        };
        let rec = |a: &str| json!({"address": a, "state": "live", "title": "", "labels": {}, "status": null});
        let mut lines = EventLines::new(&json!({"seq": 5, "terminals": [rec("t1")]}));
        let addresses = |l: &EventLines| l.live()["terminals"].as_array().unwrap().iter().map(|t| t["address"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert_eq!(addresses(&lines), ["t1"]);
        assert!(!lines.push(event(5, "title", "t1", json!({"title": "old"})).as_bytes()).terminals, "not newer than the snapshot");
        let got = lines.push(format!("{}{}", event(6, "created", "t2", rec("t2")), event(7, "title", "t1", json!({"title": "hi"}))).as_bytes());
        assert!(got.terminals && !got.docs);
        assert_eq!(addresses(&lines), ["t1", "t2"]);
        assert_eq!(lines.live()["terminals"][0]["title"], "hi");
        lines.push(event(8, "status", "t2", json!({"status": {"state": "working"}, "records": {}, "reported": true})).as_bytes());
        lines.push(event(9, "foreground", "t2", json!({"pid": 7, "name": "vim", "argv": ["vim"], "cwd": "/src"})).as_bytes());
        assert_eq!(lines.live()["terminals"][1]["status"]["state"], "working");
        assert_eq!(lines.live()["terminals"][1]["foreground"]["cwd"], "/src");
        lines.push(event(10, "finished", "t1", json!({"reason": "exited", "exit_code": 0, "signal": null, "finished_ms": 1})).as_bytes());
        assert_eq!(addresses(&lines), ["t2"], "finished: no longer live");
        lines.push(event(11, "removed", "t2", json!({})).as_bytes());
        assert!(addresses(&lines).is_empty());
        let missed = format!("{}\n", json!({"method": "missed", "params": {"seq": 20, "terminals": [rec("t9")]}}));
        let got = lines.push(missed.as_bytes());
        assert!(got.terminals && got.docs, "missed: everything again");
        assert_eq!(addresses(&lines), ["t9"]);
        assert!(lines.push(format!("{}\n", json!({"method": "event", "params": {"seq": 21, "type": "doc"}})).as_bytes()).docs);
    }

    #[test]
    fn keep_awake_uses_live_local_reports_and_forgets_them_on_gaps() {
        let rec = |address: &str| json!({"address": address, "state": "live", "status": {"state": "working"}});
        let terminals = [rec("t1"), rec("remote/t2")];
        let mut lines = EventLines::new(&json!({"seq": 5, "terminals": terminals}));
        let now = std::time::Instant::now;
        let report = |seq, terminal, state| format!("{}\n", json!({
            "method": "event", "params": {"seq": seq, "type": "status", "terminal": terminal, "data": {"status": {"state": state}}}
        }));
        assert!(!lines.local_agents_working(now()));
        lines.push(report(5, "t1", "working").as_bytes());
        lines.push(report(6, "remote/t2", "working").as_bytes());
        assert!(!lines.local_agents_working(now()));
        lines.push(report(7, "t1", "working").as_bytes());
        assert!(lines.local_agents_working(now()));
        lines.push(report(8, "t1", "blocked").as_bytes());
        assert!(!lines.local_agents_working(now()));
        lines.push(report(9, "t1", "working").as_bytes());
        let refresh = format!("{}\n", json!({"method": "missed", "params": {"seq": 9, "terminals": terminals}}));
        lines.push(refresh.as_bytes());
        assert!(lines.local_agents_working(now()));
        let missed = format!("{}\n", json!({"method": "missed", "params": {"seq": 12, "terminals": terminals}}));
        lines.push(missed.as_bytes());
        assert!(!lines.local_agents_working(now()));
        let child = format!("{}\n", json!({"method": "event", "params": {"seq": 13, "type": "status", "terminal": "t1", "data": {
            "status": {"state": "working"}, "records": {"child": {"state": "done"}}
        }}}));
        lines.push(child.as_bytes());
        assert!(!lines.local_agents_working(now()));
    }

    #[test]
    fn document_and_missed_events_survive_arbitrary_frame_boundaries() {
        for line in [b"{\"method\":\"event\",\"params\":{\"type\":\"doc\"}}\n".as_slice(), b"{\"method\":\"missed\",\"params\":{\"terminals\":[]}}\n".as_slice()] {
            for at in 1..line.len() {
                let mut lines = EventLines::default();
                assert!(!lines.push(&line[..at]).docs);
                assert!(lines.push(&line[at..]).docs);
                assert!(lines.pending.is_empty());
            }
            let mut lines = EventLines::default();
            let mut refresh = false;
            for chunk in line.chunks(3) { refresh |= lines.push(chunk).docs; }
            assert!(refresh);
        }
        let mut old = EventLines::default();
        old.push(b"{\"method\":\"mis");
        let mut replacement = EventLines::default();
        assert!(replacement.push(b"{\"method\":\"missed\"}\n").docs);
    }

    #[test]
    fn calls_after_disconnect_fail_without_waiting_for_a_reply() {
        let (writer, _frames) = mpsc::channel();
        let (_lost_tx, lost) = async_channel::bounded(1);
        let child = std::process::Command::new(std::env::current_exe().unwrap()).arg("--help").stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let core = Core {
            hello: Value::Null,
            writer,
            routes: Arc::new(Mutex::new(Routes { closed: true, ..Default::default() })),
            next_id: AtomicU64::new(1),
            child: Mutex::new(child),
            lost,
        };
        let start = std::time::Instant::now();
        assert!(core.call("doc.get", json!({"name":"kavex"})).unwrap_err().to_string().contains("lost the core"));
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(core.routes.lock().unwrap().replies.is_empty());
    }

    fn reply(id: u64, result: Value) -> Vec<u8> {
        json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string().into_bytes()
    }

    fn opening(r: &mut Routes, id: u64) -> (mpsc::Receiver<Result<Value, Value>>, async_channel::Receiver<Stream>) {
        let (reply, replied) = mpsc::channel();
        let (tx, rx) = async_channel::unbounded();
        r.replies.insert(id, Waiting { reply, stream: Some(tx) });
        (replied, rx)
    }

    fn data(rx: &async_channel::Receiver<Stream>) -> Vec<Vec<u8>> {
        std::iter::from_fn(|| rx.try_recv().ok()).filter_map(|s| if let Stream::Data(d) = s { Some(d) } else { None }).collect()
    }

    #[test]
    fn a_stream_gets_frames_sent_before_its_reply_and_nothing_is_kept_after() {
        let mut r = Routes::default();
        let (replied, rx) = opening(&mut r, 1);
        assert_eq!(r.route(7, DATA, b"before".to_vec()), None);
        assert_eq!(r.route(9, DATA, b"a detached stream".to_vec()), None);
        assert_eq!(r.route(0, DATA, reply(1, json!({"channel": 7}))), None);
        assert_eq!(replied.recv().unwrap().unwrap()["channel"], 7);
        r.route(7, DATA, b"after".to_vec());
        assert_eq!(data(&rx), [b"before".to_vec(), b"after".to_vec()]);
        assert!(r.early.is_empty(), "no call opens a stream: nothing waits for one");
    }

    #[test]
    fn a_detached_streams_last_frames_are_dropped() {
        let mut r = Routes::default();
        let (_replied, rx) = opening(&mut r, 1);
        r.route(0, DATA, reply(1, json!({"channel": 3})));
        r.streams.remove(&3);
        for _ in 0..100 {
            assert_eq!(r.route(3, DATA, vec![b'x'; 1024]), None);
        }
        assert_eq!(r.route(3, CLOSE, vec![]), None);
        assert!(r.early.is_empty() && data(&rx).is_empty());
    }

    #[test]
    fn a_stream_nobody_reads_is_closed_once() {
        let mut r = Routes::default();
        let (_replied, rx) = opening(&mut r, 1);
        r.route(0, DATA, reply(1, json!({"channel": 4})));
        drop(rx);
        assert_eq!(r.route(4, DATA, b"to nobody".to_vec()), Some(4), "the core is told to close it");
        assert!(!r.streams.contains_key(&4));
        assert_eq!(r.route(4, DATA, b"still on its way".to_vec()), None);
        assert_eq!(r.route(4, CLOSE, vec![]), None);
    }

    #[test]
    fn a_failed_attach_opens_no_stream() {
        let mut r = Routes::default();
        let (replied, _rx) = opening(&mut r, 1);
        r.route(0, DATA, json!({"jsonrpc": "2.0", "id": 1, "error": {"message": "finished"}}).to_string().into_bytes());
        assert!(replied.recv().unwrap().is_err());
        assert!(r.streams.is_empty() && r.replies.is_empty());
    }

    fn hello(generation: u64, version: &str, methods: &[&str]) -> Value {
        json!({ "generation": generation, "version": version, "methods": methods })
    }

    #[test]
    fn a_core_serves_the_app_by_generation_version_and_methods() {
        assert_eq!(check(&hello(1, "9.9.9", USES)), Ok(()));
        assert_eq!(check(&hello(1, "0.0.1", USES)), Err(Mismatch::TooOld { have: "0.0.1".into(), need: core_min().into() }));
        assert_eq!(check(&hello(2, "9.9.9", USES)), Err(Mismatch::Newer { generation: 2 }));
        assert_eq!(check(&hello(1, "9.9.9", &["terminal.run"])), Err(Mismatch::Missing(USES[1..].iter().map(|m| m.to_string()).collect())));
        // 0.10 is newer than 0.9 (numbers, not text).
        assert!(semver("0.10.0") > semver("0.9.3"));
    }
}
