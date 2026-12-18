//! Agent actions on a Browser preview. Every engine runs the same page script
//! (`agent.js`) through its `script` method, so actions are synthetic DOM
//! events on WKWebView, WebView2, CEF and the helper alike.

use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui::BackgroundExecutor;
use serde_json::{Map, Value, json};

use super::native_common::{READ_PAGE_JS, now_ms};
use super::{Reply, Session};

const AGENT_JS: &str = include_str!("agent.js");
const ACTIONS: &[&str] = &[
    "click", "hover", "type", "select", "check", "uncheck", "press", "scroll", "drag", "evaluate",
];
const MAX_WAIT_MS: u64 = 20_000;
const MAX_RESULT: usize = 64 * 1024;
const MAX_EXPRESSION: usize = 100_000;
const SETTLE: Duration = Duration::from_secs(5);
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
        "snapshot" => page.call(json!({"op": "snapshot"}), false).await,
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
    async fn script(&self, args: Value, restrict: bool, run: Option<&str>) -> Reply {
        let read_page = if args["op"] == "snapshot" { READ_PAGE_JS } else { "null" };
        let run = run.map_or_else(|| "null".to_owned(), |expression| format!("async () => (\n{expression}\n)"));
        let mut params = self.access.clone();
        params["expression"] = json!(format!("({AGENT_JS})({read_page}, {args}, {run})"));
        params["restrict"] = json!(restrict);
        let raw = self.session.request("script", params).await?;
        raw.as_str()
            .and_then(|raw| serde_json::from_str(raw).ok())
            .ok_or_else(|| "The page did not answer.".to_owned())
    }

    async fn call(&self, args: Value, restrict: bool) -> Reply {
        let value = self.script(args, restrict, None).await?;
        match value["error"].as_str() {
            Some(error) => Err(error.to_owned()),
            None => Ok(value),
        }
    }

    async fn pause(&self, ms: u64) {
        self.timer.timer(Duration::from_millis(ms)).await;
    }

    async fn here(&self) -> Value {
        let state = self.session.state.lock().unwrap().clone();
        let page = self.call(json!({"op": "location"}), false).await.unwrap_or_default();
        json!({
            "url": page.get("url").unwrap_or(&state["url"]),
            "title": page.get("title").unwrap_or(&state["title"]),
        })
    }

    async fn act(&self, method: &str, args: Value) -> Reply {
        refuse_during_design_mode(self.session)?;
        let started = now_ms();
        let mut result = if method == "evaluate" {
            self.evaluate(&args).await?
        } else {
            self.call(args, true).await?
        };
        self.pause(150).await;
        let deadline = Instant::now() + SETTLE;
        while self.session.state.lock().unwrap()["loading"] == true && Instant::now() < deadline {
            self.pause(100).await;
        }
        let here = self.here().await;
        let state = self.session.state.lock().unwrap().clone();
        result["url"] = here["url"].clone();
        result["title"] = here["title"].clone();
        if state["loading"] == true {
            result["loading"] = json!(true);
        }
        if let Some(error) = state["error"].as_str() {
            result["pageError"] = json!(error);
        }
        let console = self.session.request("console", self.access.clone()).await.unwrap_or_default();
        result["consoleErrors"] = json!(console_errors(&console, started));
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
        let started = Instant::now();
        let pending = self
            .script(json!({"op": "evaluate", "limit": MAX_RESULT}), true, Some(expression))
            .await
            .and_then(|value| value["error"].as_str().map_or(Ok(value.clone()), |error| Err(error.to_owned())))
            .map_err(|error| format!("The page could not run the expression: {error}"))?;
        loop {
            let value = self.call(json!({"op": "result", "id": pending["pending"]}), false).await?;
            if value.get("pending").is_none() {
                return Ok(value);
            }
            if started.elapsed() >= timeout {
                return Err(format!("The expression did not settle within {} ms.", timeout.as_millis()));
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
        let mut last = None;
        loop {
            match self.script(args.clone(), false, None).await {
                Ok(value) if value["error"].is_string() => return Err(value["error"].as_str().unwrap_or_default().to_owned()),
                Ok(value) if value["done"] == true && !(load && self.session.state.lock().unwrap()["loading"] == true) => {
                    let mut here = self.here().await;
                    here["waited"] = json!(started.elapsed().as_millis() as u64);
                    return Ok(here);
                }
                Ok(_) => {}
                Err(error) => last = Some(error),
            }
            if started.elapsed() >= timeout {
                let gone = if args["gone"] == true { " to disappear" } else { "" };
                let last = last.map(|error| format!(" Last error: {error}")).unwrap_or_default();
                return Err(format!("Timed out after {} ms waiting for {}{gone}.{last}", timeout.as_millis(), what.join(", ")));
            }
            self.pause(100).await;
        }
    }
}

fn refuse_during_design_mode(session: &Session) -> Result<(), String> {
    if session.state.lock().unwrap()["inspecting"] == true {
        return Err(DESIGN_MODE.into());
    }
    Ok(())
}

fn wait_limit(value: &Value, default: u64) -> Duration {
    let ms = value.as_f64().filter(|ms| ms.is_finite() && *ms >= 0.).map_or(default, |ms| ms as u64);
    Duration::from_millis(ms.min(MAX_WAIT_MS))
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
