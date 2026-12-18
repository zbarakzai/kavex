//! `kavex do <command> [--arg value ... | json]`, `kavex ls`, `kavex commands`
//! and `kavex status`: drive a running window from a shell (agents, tests)
//! over `$HERDR_APP_HOME/kavex.sock`, one JSON line each way.

use crate::mods::{self, Request};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(windows)]
use uds_windows::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::Duration;

fn socket() -> PathBuf {
    mods::app_dir().join("kavex.sock")
}

/// Serves the socket for this window. A live socket means another window owns this home.
pub fn listen(tx: async_channel::Sender<Request>) {
    let path = socket();
    if UnixStream::connect(&path).is_ok() {
        tracing::warn!("another Kavex is serving {}; `kavex do` goes there", path.display());
        return;
    }
    let _ = std::fs::remove_file(&path);
    let listener = match UnixListener::bind(&path) {
        Ok(l) => l,
        Err(e) => return tracing::warn!("cannot serve {}: {e}", path.display()),
    };
    let _ = std::thread::Builder::new().name("kavex-control".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            let tx = tx.clone();
            std::thread::spawn(move || serve(stream, tx));
        }
    });
}

fn serve(stream: UnixStream, tx: async_channel::Sender<Request>) {
    let mut line = String::new();
    if BufReader::new(&stream).read_line(&mut line).is_err() {
        return;
    }
    let reply = match serde_json::from_str::<Value>(&line) {
        Ok(cmd) => {
            crate::bench::mark("control");
            let timeout = Duration::from_secs(if cmd.get("shot").is_some() || cmd.get("browser").is_some() { 30 } else { 5 });
            let (reply_tx, reply_rx) = std::sync::mpsc::channel();
            let _ = tx.send_blocking(Request::Control { cmd, reply: reply_tx });
            reply_rx.recv_timeout(timeout).unwrap_or_else(|_| json!({ "error": "the window did not answer" }))
        }
        Err(e) => json!({ "error": format!("bad request: {e}") }),
    };
    let _ = (&stream).write_all(format!("{reply}\n").as_bytes());
}

/// One Kavex per home: a second launch brings the running window to the
/// front and quits. True when one is running (even one too busy to answer:
/// a second window would ring every alert twice).
pub fn raise_running() -> bool {
    raise_running_at(&socket())
}

fn raise_running_at(path: &std::path::Path) -> bool {
    let Ok(mut stream) = UnixStream::connect(path) else { return false };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    if stream.write_all(format!("{}\n", json!({ "raise": true })).as_bytes()).is_ok() {
        let _ = BufReader::new(&stream).read_line(&mut String::new());
    }
    true
}

/// The client side; returns the process exit code.
pub fn client(args: &[String]) -> i32 {
    if args == ["commands"] {
        println!("{}", serde_json::to_string_pretty(&crate::commands::listing()).unwrap());
        return 0;
    }
    let mut cmd = match args {
        [verb, rest @ ..] if verb == "shot" && rest.len() <= 1 => {
            let path = PathBuf::from(rest.first().map(String::as_str).unwrap_or("kavex-shot.png"));
            let path = match std::path::absolute(path) {
                Ok(path) => path,
                Err(e) => return fail(&format!("cannot resolve screenshot path: {e}")),
            };
            if path.extension().is_none_or(|ext| !ext.eq_ignore_ascii_case("png")) {
                return fail("screenshot path must end in .png");
            }
            json!({ "shot": path })
        },
        [verb] if verb == "status" => json!({ "status": true }),
        [verb] if verb == "ls" => json!({ "ls": true }),
        [verb, method, rest @ ..] if verb == "browser" => match browser_args(method, rest) {
            Ok(args) => json!({"browser":method,"args":args}),
            Err(e) => return fail(&e),
        },
        [verb, command, rest @ ..] if verb == "do" => match parse_args(rest) {
            Ok(a) => json!({ "do": command, "args": from_here(command, a) }),
            Err(e) => return fail(&e),
        },
        _ => return fail("usage: kavex ls | kavex commands | kavex status | kavex shot [file.png] | kavex do <command> [--arg value ... | json] | kavex browser <step> [json]"),
    };
    // The window's focus is unrelated to the shell issuing the command.
    // Keep the caller outside the public command arguments, including shorthand.
    if cmd.get("browser").is_some() || cmd["do"].as_str().is_some_and(|s| s.split(':').next() == Some("browser.open")) {
        if let Ok(terminal) = std::env::var("HC_TERMINAL_ID") && !terminal.is_empty() {
            cmd["terminal"] = json!(terminal);
        }
    }
    let mut stream = match UnixStream::connect(socket()) {
        Ok(s) => s,
        Err(e) => return fail(&format!("no Kavex window at {}: {e}", socket().display())),
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(35)));
    let mut line = String::new();
    if stream.write_all(format!("{cmd}\n").as_bytes()).is_err() || BufReader::new(&stream).read_line(&mut line).is_err() {
        return fail("the window hung up");
    }
    let reply: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
    if args.first().is_some_and(|v| v == "shot") {
        if let Some(error) = reply.get("error") {
            return fail(error.as_str().unwrap_or("screenshot failed"));
        }
        let Some(path) = reply.get("path").and_then(Value::as_str) else {
            return fail("the window returned no screenshot path");
        };
        println!("{path}");
    } else {
        println!("{}", serde_json::to_string_pretty(&reply).unwrap_or_default());
    }
    if reply.get("error").is_some_and(|error| !error.is_null()) { 1 } else { 0 }
}

/// A shell runs where it runs, whichever terminal has the focus: a file it names
/// is from its folder, on this computer, unless it says what machine.
fn from_here(command: &str, mut args: Value) -> Value {
    if command == "file.preview"
        && args.get("on").is_none_or(Value::is_null)
        && let Some(path) = args.get("file").and_then(Value::as_str).and_then(|f| std::path::absolute(f).ok())
    {
        args["file"] = json!(path);
        args["on"] = Value::Null;
    }
    args
}

/// `dialog accept [text]` and `dialog dismiss` read as words; flags may follow.
fn browser_args(method: &str, rest: &[String]) -> Result<Value, String> {
    let rest = &named_words(method, rest);
    let words = if method == "dialog" { rest.iter().take(2).take_while(|word| !word.starts_with("--")).count() } else { 0 };
    let flags = &rest[words..];
    let mut args = keep_page_text(parse_args(flags)?, flags);
    if words > 0 {
        if args.is_null() {
            args = json!({});
        }
        args["action"] = json!(rest[0]);
        if let Some(text) = rest.get(1).filter(|_| words == 2) {
            args["text"] = json!(text);
        }
    }
    Ok(args)
}

/// Text for the page stays as typed: `--text '{"a":1}'` types those characters.
fn keep_page_text(mut args: Value, rest: &[String]) -> Value {
    for pair in rest.chunks(2) {
        if let [flag, value] = pair
            && let Some(key) = flag.strip_prefix("--")
            && ["text", "value", "key", "selector", "url", "expression"].contains(&key)
        {
            args[key] = json!(value);
        }
    }
    args
}

/// `resize 390 844`, `resize mobile` and `appearance dark` name their setting without a flag.
fn named_words(method: &str, rest: &[String]) -> Vec<String> {
    let words = rest.iter().take_while(|word| !word.starts_with("--") && !word.trim_start().starts_with('{')).count();
    let keys: &[&str] = match (method, words) {
        ("resize", 2) => &["width", "height"],
        ("resize", 1) => &["preset"],
        ("appearance", 1) => &["scheme"],
        _ => &[],
    };
    let named = keys.iter().zip(rest).flat_map(|(key, word)| [format!("--{key}"), word.clone()]);
    named.chain(rest[keys.len()..].iter().cloned()).collect()
}

/// `--name api --argv '["pi"]'` (values that parse as JSON are JSON), or one JSON object.
fn parse_args(rest: &[String]) -> Result<Value, String> {
    match rest {
        [] => Ok(Value::Null),
        [raw] if raw.trim_start().starts_with('{') => serde_json::from_str(raw).map_err(|e| format!("args are not JSON: {e}")),
        _ => {
            let mut out = serde_json::Map::new();
            let mut it = rest.iter();
            while let Some(flag) = it.next() {
                let key = flag.strip_prefix("--").ok_or_else(|| format!("expected --<arg>, got {flag:?}"))?;
                let value = it.next().ok_or_else(|| format!("--{key} needs a value"))?;
                let v = serde_json::from_str::<Value>(value).ok().filter(|v| !v.is_string()).unwrap_or_else(|| Value::String(value.clone()));
                out.insert(key.to_owned(), v);
            }
            Ok(Value::Object(out))
        }
    }
}

/// Encode before opening the destination: GPU errors must not truncate a good shot.
pub fn save_shot(window: &gpui::Window, path: &std::path::Path) -> anyhow::Result<()> {
    let image = window.render_to_image()?;
    save_rgba_png(&image, path)
}

pub fn save_rgba_png(image: &image::RgbaImage, path: &std::path::Path) -> anyhow::Result<()> {
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, image.width(), image.height());
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_source_srgb(png::SrgbRenderingIntent::Perceptual);
        encoder.write_header()?.write_image_data(image.as_raw())?;
    }
    // A sibling temporary file keeps publication on the same filesystem.
    let temporary = path.with_file_name(format!(".kavex-shot-{}.png", std::process::id()));
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
    let result = (|| -> anyhow::Result<()> {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

fn fail(message: &str) -> i32 {
    eprintln!("kavex: {message}");
    2
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_preview_asked_from_a_shell_means_its_own_folder_and_machine() {
        let here = std::env::current_dir().unwrap();
        let asked = from_here("file.preview", json!({ "file": "plan.md" }));
        assert_eq!(asked["file"], json!(here.join("plan.md")));
        assert_eq!(asked.get("on"), Some(&Value::Null));
        let elsewhere = json!({ "file": "plan.md", "on": "vps" });
        assert_eq!(from_here("file.preview", elsewhere.clone()), elsewhere);
        assert_eq!(from_here("tab.new", json!({ "file": "plan.md" })), json!({ "file": "plan.md" }));
    }

    #[test]
    fn browser_flags_for_the_page_stay_text() {
        let typed: Vec<String> = ["--text", "{\"a\":1}", "--value", "null", "--expression", "[1,2]", "--timeout", "500"]
            .map(String::from)
            .into();
        let args = keep_page_text(parse_args(&typed).unwrap(), &typed);
        assert_eq!(args, json!({ "text": "{\"a\":1}", "value": "null", "expression": "[1,2]", "timeout": 500 }));
        let words = |rest: &[&str]| browser_args("dialog", &rest.iter().map(|w| w.to_string()).collect::<Vec<_>>());
        assert_eq!(words(&[]).unwrap(), Value::Null);
        assert_eq!(words(&["dismiss"]).unwrap(), json!({ "action": "dismiss" }));
        assert_eq!(words(&["accept", "42"]).unwrap(), json!({ "action": "accept", "text": "42" }));
        assert_eq!(words(&["accept", "--session", "1-preview"]).unwrap(), json!({ "action": "accept", "session": "1-preview" }));
        let named = |method: &str, rest: &[&str]| parse_args(&named_words(method, &rest.iter().map(|w| w.to_string()).collect::<Vec<_>>())).unwrap();
        assert_eq!(named("resize", &["390", "844", "--session", "1-tab"]), json!({ "width": 390, "height": 844, "session": "1-tab" }));
        assert_eq!(named("resize", &["mobile"]), json!({ "preset": "mobile" }));
        assert_eq!(named("appearance", &["dark"]), json!({ "scheme": "dark" }));
        assert_eq!(named("resize", &["{\"preset\":\"reset\"}"]), json!({ "preset": "reset" }));
        assert!(parse_args(&named_words("click", &["e1".to_owned()])).is_err());
    }

    #[test]
    fn a_second_launch_raises_the_running_window() {
        let dir = std::env::temp_dir().join(format!("kavex-raise-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kavex.sock");
        // Nothing running: this launch opens its own window.
        assert!(!raise_running_at(&path));
        // One running: it gets asked to come to the front.
        let listener = UnixListener::bind(&path).unwrap();
        let asked = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            (&stream).write_all(b"{\"ok\":true}\n").unwrap();
            serde_json::from_str::<Value>(&line).unwrap()
        });
        assert!(raise_running_at(&path));
        assert_eq!(asked.join().unwrap(), json!({ "raise": true }));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
