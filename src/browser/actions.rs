//! Agent actions on a Browser preview. Every engine runs the same page script
//! (`agent.js`) through its `script` method, so actions are synthetic DOM
//! events on WKWebView, WebView2, CEF and the helper alike.

use std::future::Future;
use std::sync::Arc;
use std::task::Poll;
use std::time::{Duration, Instant};

use gpui::{BackgroundExecutor, FutureExt as _};
use serde_json::{Map, Value, json};

use super::native_common::{LOCAL_ERROR, READ_PAGE_JS, now_ms};
use super::{Reply, Session};

const AGENT_JS: &str = include_str!("agent.js");
const ACTIONS: &[&str] = &[
    "click", "hover", "type", "select", "check", "uncheck", "press", "scroll", "drag", "evaluate",
];
const MAX_WAIT_MS: u64 = 20_000;
const MAX_RESULT: usize = 64 * 1024;
const MAX_EXPRESSION: usize = 100_000;
const SETTLE: Duration = Duration::from_secs(5);
const ACTION_LIMIT: Duration = Duration::from_secs(10);
const LOOKUP_LIMIT: Duration = Duration::from_secs(2);
const SIZE_LIMIT: Duration = Duration::from_millis(500);
const DESIGN_MODE: &str =
    "The person is annotating this page in Design Mode. Try again after they leave Design Mode.";

pub(super) fn handles(method: &str) -> bool {
    matches!(method, "snapshot" | "wait") || ACTIONS.contains(&method)
}

pub(super) async fn run(
    session: &Arc<Session>,
    method: &str,
    mut args: Map<String, Value>,
    timer: &BackgroundExecutor,
) -> Reply {
    let access = json!({"localOnly": args.remove("localOnly"), "_ownerOpen": args.remove("_ownerOpen")});
    // `--text 42` arrives as a number; the page wants the text.
    for key in ["text", "value", "key", "selector", "url", "expression"] {
        if let Some(value) = args.get_mut(key).filter(|v| v.is_number() || v.is_boolean()) {
            *value = json!(value.to_string());
        }
    }
    args.insert("op".into(), json!(method));
    let page = Page { session, access, timer };
    match method {
        "snapshot" => page.call(json!({"op": "snapshot"}), false, Instant::now() + ACTION_LIMIT).await,
        "wait" => page.wait(Value::Object(args)).await,
        _ => page.act(method, Value::Object(args)).await,
    }
}

struct Page<'a> {
    session: &'a Arc<Session>,
    access: Value,
    timer: &'a BackgroundExecutor,
}

impl Page<'_> {
    /// Every page call has a deadline: a page script that never returns must
    /// not hold the agent. Chromium engines also stop the script at `timeout`.
    async fn script(&self, args: Value, restrict: bool, run: Option<&str>, deadline: Instant) -> Reply {
        let left = deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
        let read_page = if args["op"] == "snapshot" { READ_PAGE_JS } else { "null" };
        // Both copies must parse, so the expression can't close the parentheses around it.
        let run = run.map_or_else(
            || "null".to_owned(),
            |expression| format!("(async () => [\n{expression}\n], async () => (\n{expression}\n))"),
        );
        let mut params = self.access.clone();
        params["expression"] = json!(format!("({AGENT_JS})({read_page}, {args}, {run})"));
        params["restrict"] = json!(restrict);
        params["timeout"] = json!(left.as_millis() as u64);
        let request = async {
            match self.session.request("script", params).with_timeout(left, self.timer).await {
                Ok(Ok(raw)) => Ok(raw),
                Ok(Err(error)) if !error.contains("terminated") => Err(error),
                _ => Err(busy(left)),
            }
        };
        let raw = unless_dialog(self.session, request).await?;
        raw.as_str()
            .and_then(|raw| serde_json::from_str(raw).ok())
            .ok_or_else(|| "The page did not answer.".to_owned())
    }

    async fn call(&self, args: Value, restrict: bool, deadline: Instant) -> Reply {
        self.script(args, restrict, None, deadline).await.and_then(answer)
    }

    async fn pause(&self, ms: u64) {
        self.timer.timer(Duration::from_millis(ms)).await;
    }

    async fn here(&self) -> Value {
        let state = self.session.state.lock().unwrap().clone();
        let page = self
            .call(json!({"op": "location"}), false, Instant::now() + LOOKUP_LIMIT)
            .await
            .unwrap_or_default();
        json!({
            "url": page.get("url").unwrap_or(&state["url"]),
            "title": page.get("title").unwrap_or(&state["title"]),
        })
    }

    async fn act(&self, method: &str, args: Value) -> Reply {
        refuse_during_design_mode(self.session)?;
        let started = now_ms();
        let before = self.session.state.lock().unwrap().clone();
        let mut result = if method == "evaluate" {
            self.evaluate(&args).await?
        } else {
            self.call(args, true, Instant::now() + ACTION_LIMIT).await?
        };
        settle(self.session, self.timer, &before).await;
        let here = self.here().await;
        let state = self.session.state.lock().unwrap().clone();
        result["url"] = here["url"].clone();
        result["title"] = here["title"].clone();
        if state["loading"] == true {
            result["loading"] = json!(true);
        }
        if let Some(blocked) = blocked(&state, started) {
            result["blocked"] = json!(blocked);
        } else if let Some(error) = state["error"].as_str() {
            result["pageError"] = json!(error);
        }
        let console = self.session.request("console", self.access.clone()).await.unwrap_or_default();
        result["consoleErrors"] = json!(console_errors(&console, started));
        let dialog = self.session.dialog.lock().unwrap().clone();
        // The action's navigation waits for the answer.
        if dialog["kind"] == "beforeunload" {
            return Err(dialog_error(&dialog).unwrap_or_default());
        }
        if dialog.is_object() {
            result["dialog"] = dialog;
        }
        Ok(result)
    }

    async fn evaluate(&self, args: &Value) -> Reply {
        let expression = args["expression"]
            .as_str()
            .filter(|expression| !expression.trim().is_empty())
            .ok_or("evaluate needs --expression")?;
        if expression.len() > MAX_EXPRESSION {
            return Err(format!("--expression is limited to {MAX_EXPRESSION} bytes."));
        }
        let timeout = wait_limit(&args["timeout"], 10_000);
        let deadline = Instant::now() + timeout;
        let start = |inline: bool| async move {
            let args = json!({"op": "evaluate", "limit": MAX_RESULT, "expression": (!inline).then_some(expression)});
            self.script(args, true, inline.then_some(expression), deadline)
                .await
                .and_then(answer)
                .map_err(|error| format!("The page could not run the expression: {error}"))
        };
        let mut pending = start(false).await?;
        // A page whose CSP forbids compiling strings gets the expression inline.
        if pending["evalBlocked"] == true {
            pending = start(true).await?;
        }
        loop {
            if Instant::now() >= deadline {
                return Err(format!(
                    "The expression did not settle within {} ms.{}",
                    timeout.as_millis(),
                    capped(&args["timeout"])
                ));
            }
            let value = self.call(json!({"op": "result", "id": pending["pending"]}), false, deadline).await?;
            if value.get("pending").is_none() {
                return Ok(value);
            }
            self.pause(50).await;
        }
    }

    async fn wait(&self, mut args: Value) -> Reply {
        let what: Vec<String> = ["ref", "selector", "text", "url"]
            .iter()
            .filter_map(|key| Some(format!("{key} {}", args.get(*key)?)))
            .chain((args["load"] == true).then(|| "load".to_owned()))
            .collect();
        if what.is_empty() {
            return Err("wait needs --ref, --selector, --text, --url or --load true".into());
        }
        let timeout = wait_limit(&args["timeout"], 5_000);
        let load = args["load"] == true;
        args["op"] = json!("probe");
        let started = Instant::now();
        let deadline = started + timeout;
        let mut last = None;
        loop {
            match self.script(args.clone(), false, None, deadline).await {
                Ok(value) if value["error"].is_string() => return Err(value["error"].as_str().unwrap_or_default().to_owned()),
                Ok(value)
                    if value["done"] == true
                        && Instant::now() <= deadline
                        && !(load && self.session.state.lock().unwrap()["loading"] == true) =>
                {
                    let mut here = self.here().await;
                    here["waited"] = json!(started.elapsed().as_millis() as u64);
                    return Ok(here);
                }
                Ok(_) => {}
                Err(error) if self.session.dialog.lock().unwrap().is_object() => return Err(error),
                Err(error) => last = Some(error),
            }
            if Instant::now() >= deadline {
                let gone = if args["gone"] == true { " to disappear" } else { "" };
                let last = last.map(|error| format!(" Last error: {error}")).unwrap_or_default();
                return Err(format!(
                    "Timed out after {} ms waiting for {}{gone}.{}{last}",
                    timeout.as_millis(),
                    what.join(", "),
                    capped(&args["timeout"])
                ));
            }
            self.pause(100).await;
        }
    }
}

/// An agent's navigation. It fails at once when the page opens a dialog: a
/// beforeunload prompt holds the navigation until someone answers.
pub(super) async fn navigate(session: &Arc<Session>, method: &str, params: Value, timer: &BackgroundExecutor) -> Reply {
    session.leave_dialog().await;
    let before = session.state.lock().unwrap().clone();
    let reply = unless_dialog(session, session.request(method, params)).await?;
    // Engines answer these before the page has agreed to leave.
    if method != "navigate" {
        settle(session, timer, &before).await;
    }
    dialog_error(&session.dialog.lock().unwrap()).map_or(Ok(reply), Err)
}

/// Lets a navigation that just began load, unless a dialog holds it. Only one
/// that began after `before` counts, not a page still loading slow images.
async fn settle(session: &Session, timer: &BackgroundExecutor, before: &Value) {
    let loading = || {
        let now = session.state.lock().unwrap();
        now["loading"] == true && (before["loading"] != true || now["url"] != before["url"])
    };
    timer.timer(Duration::from_millis(150)).await;
    let deadline = Instant::now() + SETTLE;
    while loading() && session.dialog.lock().unwrap().is_null() && Instant::now() < deadline {
        timer.timer(Duration::from_millis(100)).await;
    }
}

/// The size the page lays out at, in CSS pixels, or None while a dialog or a script holds the
/// page. After a resize it waits up to a second for the page to reach the device's size.
pub(super) async fn page_size(
    session: &Arc<Session>,
    access: &Value,
    resized: bool,
    timer: &BackgroundExecutor,
) -> Option<(u64, u64)> {
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        if resized {
            timer.timer(Duration::from_millis(100)).await;
        }
        if session.dialog.lock().unwrap().is_object() {
            return None;
        }
        let mut params = access.clone();
        params["expression"] = json!("JSON.stringify([innerWidth, innerHeight])");
        params["timeout"] = json!(SIZE_LIMIT.as_millis() as u64);
        let raw = session.request("script", params).with_timeout(SIZE_LIMIT, timer).await.ok()?.ok()?;
        let (width, height): (f64, f64) = serde_json::from_str(raw.as_str()?).ok()?;
        let size = (width.round() as u64, height.round() as u64);
        if !resized || session.fits_device(size) || Instant::now() >= deadline {
            return Some(size);
        }
    }
}

/// What an agent reads while the page holds a dialog open.
fn dialog_error(dialog: &Value) -> Option<String> {
    let kind = dialog["kind"].as_str()?;
    let message: String = dialog["message"].as_str().unwrap_or_default().chars().take(200).collect();
    let message = if message.is_empty() { String::new() } else { format!(": {message:?}") };
    let answer = match kind {
        "alert" => "kavex browser dialog accept",
        "prompt" => "kavex browser dialog accept \"<text>\" or kavex browser dialog dismiss",
        "beforeunload" => "kavex browser dialog accept (leave the page) or kavex browser dialog dismiss (stay)",
        _ => "kavex browser dialog accept or kavex browser dialog dismiss",
    };
    let article = if kind == "alert" { "an" } else { "a" };
    Some(format!("The page opened {article} {kind} dialog{message}. Answer it with {answer}."))
}

/// What the page answers, or an error naming the dialog it shows or opens
/// meanwhile: its scripts, pixels and loads wait until the dialog is answered.
pub(super) async fn unless_dialog<T>(session: &Session, request: impl Future<Output = Result<T, String>>) -> Result<T, String> {
    let open = || dialog_error(&session.dialog.lock().unwrap());
    let opens = async {
        loop {
            let changes = session.dialog_changes();
            if let Some(error) = open() {
                return Err(error);
            }
            let _ = changes.recv().await;
        }
    };
    if let Some(error) = open() {
        return Err(error);
    }
    let (mut request, mut opens) = (std::pin::pin!(request), std::pin::pin!(opens));
    std::future::poll_fn(|cx| match request.as_mut().poll(cx) {
        Poll::Ready(reply) => Poll::Ready(reply.map_err(|error| open().unwrap_or(error))),
        Poll::Pending => opens.as_mut().poll(cx),
    })
    .await
}

fn answer(value: Value) -> Reply {
    match value["error"].as_str() {
        Some(error) => Err(error.to_owned()),
        None => Ok(value),
    }
}

fn busy(waited: Duration) -> String {
    format!(
        "The page was still running a script after {} ms. If it stays stuck, run kavex browser reload or kavex browser restart.",
        waited.as_millis()
    )
}

/// What the page tried to open while the agent lock kept it on localhost.
fn blocked(state: &Value, since: u64) -> Option<String> {
    let recent = state["blocked"]["at"].as_u64().is_some_and(|at| at + 50 >= since);
    match state["blocked"]["url"].as_str() {
        Some(url) if recent && state["blocked"]["window"] == true => {
            Some(format!("Kept a new window for {url} closed: none open while an agent acts."))
        }
        Some(url) if recent => Some(format!("Kept the page on localhost: blocked {url}.")),
        _ if state["error"] == LOCAL_ERROR => Some("Kept the page on localhost: blocked a page outside it.".into()),
        _ => None,
    }
}

pub(super) fn refuse_during_design_mode(session: &Session) -> Result<(), String> {
    if session.state.lock().unwrap()["inspecting"] == true {
        return Err(DESIGN_MODE.into());
    }
    Ok(())
}

fn wait_limit(value: &Value, default: u64) -> Duration {
    let ms = value.as_f64().filter(|ms| ms.is_finite() && *ms >= 0.).map_or(default, |ms| ms as u64);
    Duration::from_millis(ms.min(MAX_WAIT_MS))
}

fn capped(value: &Value) -> String {
    match value.as_f64() {
        Some(ms) if ms > MAX_WAIT_MS as f64 => format!(" (--timeout is capped at {MAX_WAIT_MS} ms.)"),
        _ => String::new(),
    }
}

/// The engines keep differently shaped console records; this keeps the errors
/// logged since `since` (milliseconds since the epoch).
fn console_errors(records: &Value, since: u64) -> Vec<Value> {
    let records = records.as_array().or_else(|| records["entries"].as_array());
    records
        .into_iter()
        .flatten()
        .filter(|record| {
            let error = record["level"] == "error" || matches!(record["type"].as_str(), Some("error" | "pageerror"));
            let at = ["at", "time", "timestamp"].iter().find_map(|key| record[*key].as_f64());
            error && at.is_some_and(|at| at + 50. >= since as f64)
        })
        .take(20)
        .map(|record| record["text"].clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_actions_stay_agent_only_respect_design_mode_and_bound_their_waits() {
        assert!(handles("click") && handles("evaluate") && handles("wait") && handles("snapshot"));
        assert!(!handles("navigate") && !handles("script"));
        assert!(super::super::validate_method("script").is_err());
        assert!(super::super::validate_agent_method("script").is_err());
        assert!(super::super::validate_agent_method("inspect").is_err());
        assert!(super::super::validate_agent_method("click").is_ok() && super::super::validate_agent_method("reload").is_ok());

        let session = super::super::get(78123, "agent-actions").unwrap();
        *session.state.lock().unwrap() = json!({"url": "http://localhost:3000/", "inspecting": true});
        assert_eq!(refuse_during_design_mode(&session), Err(DESIGN_MODE.to_owned()));
        session.state.lock().unwrap()["inspecting"] = json!(false);
        assert!(refuse_during_design_mode(&session).is_ok());
        super::super::release(&session);

        assert_eq!(wait_limit(&Value::Null, 5_000), Duration::from_secs(5));
        assert_eq!(wait_limit(&json!(250), 5_000), Duration::from_millis(250));
        assert_eq!(wait_limit(&json!(600_000), 5_000), Duration::from_millis(MAX_WAIT_MS));
        assert_eq!(wait_limit(&json!(-1), 5_000), Duration::from_secs(5));
        assert!(capped(&json!(25_000)).contains("capped") && capped(&json!(20_000)).is_empty());

        let state = json!({"blocked": {"url": "http://10.0.0.2/", "at": 10_000}, "error": null});
        assert_eq!(blocked(&state, 9_000).as_deref(), Some("Kept the page on localhost: blocked http://10.0.0.2/."));
        assert_eq!(blocked(&state, 20_000), None);
        assert!(blocked(&json!({"error": LOCAL_ERROR}), 20_000).is_some());
        assert!(busy(Duration::from_millis(1_000)).contains("1000 ms"));
        assert_eq!(dialog_error(&Value::Null), None);
        let prompt = dialog_error(&json!({"kind": "prompt", "message": "Your name?"})).unwrap();
        assert!(dialog_error(&json!({"kind": "alert"})).unwrap().starts_with("The page opened an alert dialog. Answer"));
        assert!(prompt.starts_with("The page opened a prompt dialog: \"Your name?\".") && prompt.contains("dialog dismiss"));
        assert!(dialog_error(&json!({"kind": "beforeunload", "message": ""})).unwrap().contains("a beforeunload dialog. Answer it"));

        let since = 10_000;
        let webkit = json!({"entries": [
            {"level": "error", "text": "old", "at": 1_000},
            {"level": "log", "text": "fine", "at": 10_500},
            {"level": "error", "text": "webkit", "at": 10_500},
        ]});
        assert_eq!(console_errors(&webkit, since), vec![json!("webkit")]);
        let others = json!([
            {"type": "pageerror", "text": "webview2", "at": 10_001},
            {"level": "error", "text": "cef", "time": 10_002},
            {"level": "error", "text": "helper", "timestamp": 10_003},
            {"level": "warning", "text": "noise", "timestamp": 10_004},
        ]);
        assert_eq!(console_errors(&others, since), vec![json!("webview2"), json!("cef"), json!("helper")]);
    }
}
