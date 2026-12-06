//! Private launch seam for the machine-side recovery helper.

use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeMap, path::Path, process::Stdio};

#[derive(Deserialize)]
struct Descriptor {
    enabled: bool,
    node: String,
    runtime: String,
    db: String,
}

pub(crate) struct Launch {
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub enrollment: String,
}

#[derive(Deserialize)]
struct AcceptedProbe {
    agent: String,
    enrollment: String,
}

fn probe_reply(stdout: &[u8]) -> Option<AcceptedProbe> {
    let reply: AcceptedProbe = serde_json::from_slice(stdout).ok()?;
    let key = reply.agent.as_bytes();
    let nonce = reply.enrollment.as_bytes();
    if key.len() > 64 || !key.first().is_some_and(u8::is_ascii_lowercase)
        || !key.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        || nonce.len() != 32 || !nonce.iter().all(u8::is_ascii_hexdigit)
    {
        return None;
    }
    Some(reply)
}

fn owner_id(id: &str) -> bool {
    (1..=200).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

fn descriptor(text: &str, core_id: &str) -> Option<Descriptor> {
    let doc: Value = serde_json::from_str(text).ok()?;
    if doc["version"].as_u64() != Some(1) || !owner_id(core_id) {
        return None;
    }
    let entry: Descriptor = Descriptor::deserialize(doc.get("machines")?.get(core_id)?).ok()?;
    (entry.enabled && entry.paths_valid()).then_some(entry)
}

/// The helper files `stage.cjs` copies into a bundle.
fn staged_file(name: &str) -> bool {
    let capture = name.strip_prefix("capture-").and_then(|rest| rest.rsplit_once('.')).is_some_and(|(stem, ext)| {
        !stem.is_empty() && stem.bytes().all(|b| b.is_ascii_lowercase() || b == b'-') && ["mjs", "js", "ts", "json"].contains(&ext)
    });
    capture || ["runtime.mjs", "entry.mjs", "owner-lifetime.mjs", "shared.js", "adapters.js", "capture.js"].contains(&name)
}

fn bundle_current(runtime: &Path, shipped: &Path) -> bool {
    let (Some(bundle), Ok(files)) = (runtime.parent(), std::fs::read_dir(shipped)) else { return false };
    files.flatten().filter_map(|file| file.file_name().into_string().ok()).filter(|name| staged_file(name)).all(|name| {
        matches!((std::fs::read(shipped.join(&name)), std::fs::read(bundle.join(&name))), (Ok(a), Ok(b)) if a == b)
    })
}

/// An update ships a new helper, but each enrolled core keeps the bundle staged
/// when Save sessions was turned on. Stage the shipped one, keeping the database
/// and the on/off choice. Running agents keep the bundle they started with.
pub(crate) fn refresh_helpers() {
    let app = crate::mods::app_dir();
    let path = app.join("recovery-machines.json");
    let shipped = app.join("mods").join("session-recovery");
    let Ok(Some(text)) = crate::mod_files::read(&path) else { return };
    let Ok(mut doc) = serde_json::from_str::<Value>(&text) else { return };
    let ids: Vec<String> = doc["machines"].as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default();
    let mut changed = false;
    for id in ids {
        let Some(entry) = descriptor(&text, &id) else { continue };
        if bundle_current(Path::new(&entry.runtime), &shipped) {
            continue;
        }
        if let Some(staged) = entry.stage(&app, &shipped, &id) {
            doc["machines"][&id]["node"] = staged.node.into();
            doc["machines"][&id]["runtime"] = staged.runtime.into();
            changed = true;
        }
    }
    if !changed {
        return;
    }
    let next = serde_json::to_string_pretty(&doc).expect("JSON serializes") + "\n";
    if let Err(e) = crate::mod_files::write(&path, &next, Some(&text)) {
        tracing::warn!("recovery helper refresh: {e}");
    }
}

impl Descriptor {
    fn paths_valid(&self) -> bool {
        let absolute = |p: &str| Path::new(p).is_absolute() && !p.chars().any(char::is_control);
        [&self.node, &self.runtime, &self.db].into_iter().all(|p| absolute(p))
            && Path::new(&self.runtime).file_name().is_some_and(|name| name == "runtime.mjs")
    }

    fn stage(&self, app: &Path, shipped: &Path, core_id: &str) -> Option<Descriptor> {
        let out = crate::spawn::command(&self.node)
            .arg(shipped.join("stage.cjs"))
            .args([app.as_os_str(), core_id.as_ref(), self.db.as_ref()])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output().ok()?;
        let staged: Descriptor = serde_json::from_slice(&out.stdout).ok().filter(|_| out.status.success())?;
        (staged.db == self.db && staged.paths_valid()).then_some(staged)
    }

    fn launch(&self, core_id: &str, enrollment: String, agent: &str, argv: &[String]) -> Launch {
        let mut managed = vec![self.node.clone(), self.runtime.clone(), "start".into(), agent.into(), "--".into()];
        managed.extend_from_slice(argv);
        let env = BTreeMap::from([
            ("KAVEX_RECOVERY_CORE_ID".into(), core_id.into()),
            ("KAVEX_RECOVERY_ENROLLMENT_ID".into(), enrollment.clone()),
            ("KAVEX_RECOVERY_DB".into(), self.db.clone()),
        ]);
        Launch { argv: managed, env, enrollment }
    }

    fn probe(&self, core_id: &str, argv: &[String], cwd: &Path) -> Option<Launch> {
        let probed = crate::spawn::command(&self.node)
            .args(["-e", PROBE, &self.runtime, "probe", "--"])
            .args(argv)
            .current_dir(cwd)
            .env("KAVEX_RECOVERY_DB", &self.db)
            .env("KAVEX_RECOVERY_CORE_ID", core_id)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output().ok()?;
        if !probed.status.success() {
            return None;
        }
        let accepted = probe_reply(&probed.stdout)?;
        let launch = self.launch(core_id, accepted.enrollment, &accepted.agent, argv);
        #[cfg(windows)]
        if !powershell_command_fits(&powershell_start(&launch.argv)) {
            // Keep the original launch and its environment when the managed
            // wrapper would add more than CreateProcessW can carry.
            return None;
        }
        Some(launch)
    }
}

// The helper checks Node/SQLite, the DB and the actual supported agent mode.
// The nonce is created only after that succeeds. The probe receives argv as
// data and never runs the interactive agent.
const PROBE: &str = r#"
const { spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const result = spawnSync(process.execPath, process.argv.slice(1), {
  encoding: "utf8", timeout: 4500, windowsHide: true,
});
try {
  const response = JSON.parse(result.stdout);
  if (result.status === 0 && response.ok === true && typeof response.agent === "string") {
    const enrollment = randomBytes(16).toString("hex");
    process.stdout.write(JSON.stringify({ agent: response.agent, enrollment }));
  }
} catch {}
"#;

// The real interactive shell sees profile functions and PowerShell aliases that
// an app worker's PATH probe cannot see. The first five words are the helper;
// the sixth is the original command. Pass the shell's resolved file to Node.
pub(crate) const POSIX_START: &str = r#"kavex_recovery_program=$(command -v "$6"); case "$kavex_recovery_program" in
  /*) kavex_node=$1 kavex_runtime=$2 kavex_action=$3 kavex_agent=$4 kavex_separator=$5
      shift 6
      "$kavex_node" "$kavex_runtime" "$kavex_action" "$kavex_agent" "$kavex_separator" "$kavex_recovery_program" "$@" ;;
  *) shift 5; "$@" ;;
esac"#;

pub(crate) const FISH_START: &str = r#"set -l kavex_recovery_program (command -v $argv[7])
if not functions -q $argv[7]; and string match -q '/*' -- "$kavex_recovery_program"
  command $argv[2..6] "$kavex_recovery_program" $argv[8..]
else
  command $argv[7..]
end"#;

// Windows PowerShell 5.1 serializes native argv again. Keep all original words
// inside the JSON payload and invoke Node with fixed bootstrap arguments.
const POWERSHELL_BOOTSTRAP: &str = r#"const payload=process.env.KAVEX_RECOVERY_START_ARGV;
delete process.env.KAVEX_RECOVERY_START_ARGV;
const end=payload.indexOf('\n');
const words=JSON.parse(payload.slice(end+1));
if(process.argv[1]==='probe') words[1]='probe';
words[4]=payload.slice(0,end);
process.argv=[process.execPath,...words];
import(require('node:url').pathToFileURL(process.argv[1]).href)"#;

pub(crate) fn powershell_start(argv: &[String]) -> String {
    use crate::programs::powershell_line;
    let original = &argv[5..];
    let name = powershell_line(&original[..1]);
    let payload = powershell_line(&[serde_json::to_string(&argv[1..]).expect("argv serializes")]);
    let bootstrap = powershell_line(&[argv[0].clone(), "-e".into(), POWERSHELL_BOOTSTRAP.into()]);
    let probe = powershell_line(&[argv[0].clone(), "--no-warnings".into(), "-e".into(), POWERSHELL_BOOTSTRAP.into(), "probe".into()]);
    // The staying shell can select a longer CMD launcher than the app probe saw.
    // Check its exact argv before any start so a decline can use PowerShell's
    // ordinary quoting and budget, without treating a child exit as a decline.
    // A PowerShell script the helper declines still starts: its ordinary path
    // calls the script as this shell would.
    format!(
        "$kavexRecoveryName = [System.Management.Automation.WildcardPattern]::Escape({}); \
         $kavexRecoveryProgram = Microsoft.PowerShell.Core\\Get-Command -Name $kavexRecoveryName -ErrorAction SilentlyContinue; \
         $kavexRecoveryManaged = $false; \
         if ($null -ne $kavexRecoveryProgram -and $kavexRecoveryProgram.CommandType -in @('Application','ExternalScript')) {{ \
             $kavexRecoveryPrevious = $env:KAVEX_RECOVERY_START_ARGV; \
             try {{ \
                 $env:KAVEX_RECOVERY_START_ARGV = $kavexRecoveryProgram.Path + [char]10 + {}; \
                 if ([IO.Path]::GetExtension($kavexRecoveryProgram.Path) -in @('.cmd','.bat')) {{ \
                     try {{ \
                         $kavexRecoveryProbe = {probe}; \
                         $kavexRecoveryManaged = $LASTEXITCODE -eq 0 -and '{{\"ok\":true}}' -ceq $kavexRecoveryProbe; \
                     }} catch {{}} \
                 }} else {{ $kavexRecoveryManaged = $true }}; \
                 if ($kavexRecoveryManaged) {{ {bootstrap} }} \
             }} finally {{ $env:KAVEX_RECOVERY_START_ARGV = $kavexRecoveryPrevious }} \
         }}; \
         if (-not $kavexRecoveryManaged) {{ {} }}",
        &name[2..], &payload[2..], powershell_line(original),
    )
}

/// A managed agent from a launch that runs its program directly (`pane.split`,
/// `terminal.open` beside a pane). The shell only hands it to the helper and
/// exits with its code, so the pane still closes when the agent exits.
pub(crate) fn direct_argv(argv: Vec<String>) -> Vec<String> {
    if cfg!(windows) {
        // Like a direct launch, no profile runs. `-Command` alone exits with 0 or 1.
        let script = format!("{}; exit $LASTEXITCODE", powershell_start(&argv));
        return vec![crate::window::shell(), "-NoLogo".into(), "-NoProfile".into(), "-Command".into(), script];
    }
    posix_direct_argv("sh", argv)
}

fn posix_direct_argv(sh: &str, argv: Vec<String>) -> Vec<String> {
    let mut run = vec![sh.into(), "-c".into(), POSIX_START.into(), "sh".into()];
    run.extend(argv);
    run
}

#[cfg(windows)]
const WINDOWS_COMMAND_LIMIT: usize = 32_767;

// The core resolves the shell path before calling CreateProcessW with a null
// application name. Reserve room for that MAX_PATH-bounded executable, its
// quotes, the shell flags and the terminating NUL.
#[cfg(windows)]
const POWERSHELL_PREFIX_BUDGET: usize = 512;

#[cfg(windows)]
fn powershell_command_fits(script: &str) -> bool {
    let mut units = POWERSHELL_PREFIX_BUDGET + 2; // The outer quotes around -Command's argument.
    let mut slashes = 0;
    for ch in script.chars() {
        units += ch.len_utf16();
        match ch {
            '\\' => slashes += 1,
            '"' => {
                // Windows doubles these slashes and escapes the quote itself.
                units += slashes + 1;
                slashes = 0;
            }
            _ => slashes = 0,
        }
    }
    units + slashes <= WINDOWS_COMMAND_LIMIT
}

/// Called on the launch worker. The helper identifies compatible commands.
pub(crate) fn prepare(hello: &Value, argv: &[String], cwd: Option<&str>, on: Option<&str>) -> Option<Launch> {
    if on.is_some() || argv.first().is_none_or(String::is_empty) {
        return None;
    }
    let core_id = hello.pointer("/core/id")?.as_str()?;
    let text = crate::mod_files::read(&crate::mods::app_dir().join("recovery-machines.json")).ok()??;
    let entry = descriptor(&text, core_id)?;
    let cwd = cwd.map(std::path::PathBuf::from).unwrap_or_else(crate::mods::home);
    entry.probe(core_id, argv, &cwd)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn enrollment_is_scoped_to_the_core_and_requires_absolute_paths() {
        let node = if cfg!(windows) { "C:/node.exe" } else { "/usr/bin/node" };
        let root = if cfg!(windows) { "C:/recovery" } else { "/recovery" };
        let doc = json!({"version": 1, "machines": {"core-id": {
            "enabled": true, "node": node, "runtime": format!("{root}/runtime.mjs"),
            "db": format!("{root}/recovery.sqlite")
        }}});
        assert!(descriptor(&doc.to_string(), "core-id").is_some());
        assert!(descriptor(&doc.to_string(), "display-name").is_none());
        assert!(descriptor("{", "core-id").is_none());
        for (key, bad) in [("node", json!("node")), ("runtime", json!("../runtime.mjs")),
            ("db", json!(format!("{root}/bad\npath"))), ("enabled", json!(false))] {
            let mut invalid = doc.clone();
            invalid["machines"]["core-id"][key] = bad;
            assert!(descriptor(&invalid.to_string(), "core-id").is_none(), "{key}");
        }

        // A start restages only when a helper file the bundle holds differs.
        let fixture = std::env::temp_dir().join(format!("kavex-recovery-bundle-{}", std::process::id()));
        let (shipped, bundle) = (fixture.join("shipped"), fixture.join("bundle"));
        for dir in [&shipped, &bundle] {
            std::fs::create_dir_all(dir).unwrap();
            for (name, text) in [("runtime.mjs", "runtime"), ("capture-claude.mjs", "hook")] {
                std::fs::write(dir.join(name), text).unwrap();
            }
        }
        std::fs::write(shipped.join("main.js"), "the mod, not the helper").unwrap();
        let runtime = bundle.join("runtime.mjs");
        assert!(bundle_current(&runtime, &shipped));
        std::fs::write(shipped.join("capture-claude.mjs"), "hook that follows /clear").unwrap();
        assert!(!bundle_current(&runtime, &shipped));
        assert!(staged_file("capture-more-report.mjs") && staged_file("adapters.js"));
        assert!(!staged_file("stage.cjs") && !staged_file("capture-Bad.mjs") && !staged_file("capture-.js"));
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn launch_keeps_the_task_in_argv_and_the_enrollment_in_terminal_env() {
        let entry = Descriptor {
            enabled: true, node: "/node path".into(), runtime: "/helper path/runtime.mjs".into(), db: "/private/recovery.sqlite".into(),
        };
        let original = ["agy", "", "task with 'quotes' and $expansion"].map(str::to_owned);
        let nonce = "e1234567890123456789012345678901";
        let reply = json!({"agent": "antigravity", "enrollment": nonce});
        let accepted = probe_reply(reply.to_string().as_bytes()).unwrap();
        let launch = entry.launch("core-id", accepted.enrollment, &accepted.agent, &original);
        assert_eq!(launch.argv[..5], ["/node path", "/helper path/runtime.mjs", "start", "antigravity", "--"]);
        assert_eq!(launch.argv[5..], original);
        assert_eq!(launch.env["KAVEX_RECOVERY_CORE_ID"], "core-id");
        assert_eq!(launch.env["KAVEX_RECOVERY_ENROLLMENT_ID"], nonce);
        assert_eq!(launch.env["KAVEX_RECOVERY_DB"], "/private/recovery.sqlite");
        assert_eq!(launch.env.len(), 3);
        assert_eq!(launch.enrollment, nonce);
    }

    #[test]
    fn malformed_canonical_keys_and_enrollments_decline_launch() {
        let nonce = "0123456789abcdef0123456789abcdef";
        for agent in ["", "Agy", "--agy", "a/b", "a\nb", "open code"] {
            assert!(probe_reply(json!({"agent": agent, "enrollment": nonce}).to_string().as_bytes()).is_none());
        }
        assert!(probe_reply(br#"{"agent":"opencode2","enrollment":"not-a-nonce"}"#).is_none());
        assert!(probe_reply(br#"{"agent":"opencode2"}"#).is_none());
        assert!(probe_reply(json!({"agent": "opencode2", "enrollment": nonce}).to_string().as_bytes()).is_some());
    }

    #[test]
    fn missing_node_declines_managed_launch() {
        let cwd = std::env::current_dir().unwrap();
        let entry = Descriptor {
            enabled: true,
            node: cwd.join("nonexistent-recovery-node").to_string_lossy().into_owned(),
            runtime: cwd.join("runtime.mjs").to_string_lossy().into_owned(),
            db: cwd.join("recovery.sqlite").to_string_lossy().into_owned(),
        };
        assert!(entry.probe("core-id", &["pi".into()], &cwd).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn powershell_keeps_the_users_function_or_alias_and_its_task() {
        let task = "a 'quoted' task; $(not-a-command)";
        let argv = ["Write-Output", "managed", "start", "pi", "--", "pi", task].map(str::to_owned);
        for declaration in [
            "function pi { Write-Output ('user function: ' + $args[0]) }",
            "function userPi { Write-Output ('user function: ' + $args[0]) }; Set-Alias pi userPi",
        ] {
            let script = format!("{declaration}; {}", powershell_start(&argv));
            let reply = crate::spawn::command("powershell.exe")
                .args(["-NoLogo", "-NoProfile", "-Command", &script]).output().unwrap();
            assert!(reply.status.success(), "{}", String::from_utf8_lossy(&reply.stderr));
            assert_eq!(String::from_utf8_lossy(&reply.stdout).trim(), format!("user function: {task}"));
        }
    }

    #[cfg(windows)]
    #[test]
    fn powershell_51_delivers_exact_argv_to_the_native_node_receiver() {
        let Ok(node) = crate::spawn::command("node.exe")
            .args(["-p", "process.execPath"]).output() else { return };
        assert!(node.status.success());
        let node = String::from_utf8(node.stdout).unwrap().trim().to_owned();
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let fixture = std::env::temp_dir().join(format!("kavex-recovery-argv-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&fixture).unwrap();
        let runtime = fixture.join("runtime.mjs");
        std::fs::write(&runtime, "console.log(JSON.stringify({argv:process.argv.slice(2),payload:process.env.KAVEX_RECOVERY_START_ARGV??null}))").unwrap();
        let task = ["one \"quoted\" task", "", "tail \\", "one 'quote' and $literal"];
        let mut argv = vec![node.clone(), runtime.to_string_lossy().into_owned(), "start".into(), "pi".into(), "--".into(), node];
        argv.extend(task.map(str::to_owned));
        let script = format!(
            "$env:KAVEX_RECOVERY_START_ARGV = 'previous'; {}; Write-Output \"restored: $env:KAVEX_RECOVERY_START_ARGV\"",
            powershell_start(&argv)
        );
        let reply = crate::spawn::command("powershell.exe")
            .args(["-NoLogo", "-NoProfile", "-Command", &script]).output().unwrap();
        std::fs::remove_file(&runtime).unwrap();
        std::fs::remove_dir(&fixture).unwrap();
        assert!(reply.status.success(), "{}", String::from_utf8_lossy(&reply.stderr));
        let stdout = String::from_utf8(reply.stdout).unwrap();
        let mut lines = stdout.lines();
        let received: Value = serde_json::from_str(lines.next().expect("Node received the handoff")).unwrap();
        let words = received["argv"].as_array().unwrap();
        assert_eq!(words[..3], [json!("start"), json!("pi"), json!("--")]);
        assert!(Path::new(words[3].as_str().unwrap()).is_absolute());
        assert_eq!(words[4..], task.map(|word| json!(word)));
        assert_eq!(received["payload"], Value::Null);
        assert_eq!(lines.next(), Some("restored: previous"));
    }

    #[cfg(windows)]
    #[test]
    fn powershell_51_keeps_the_ordinary_cmd_launch_at_the_helper_boundary() {
        let Ok(node) = crate::spawn::command("node.exe")
            .args(["-e", "require('node:sqlite'); console.log(process.execPath)"]).output() else { return };
        if !node.status.success() { return; } // The runtime requires Node with SQLite.
        let node = String::from_utf8(node.stdout).unwrap().trim().to_owned();
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let fixture = std::env::temp_dir().join(format!("kv-{stamp:x}"));
        let padding = 224_usize.saturating_sub(fixture.to_string_lossy().encode_utf16().count());
        let shell_bin = fixture.join(format!("shell {}", "x".repeat(padding)));
        std::fs::create_dir_all(&shell_bin).unwrap();
        let launcher = shell_bin.join("pi.cmd");
        std::fs::write(&launcher, concat!(
            "@if \"%~1\"==\"--version\" (echo 1.7.0& exit /b 0)\r\n",
            "@if \"%~1\"==\"--extension\" goto managed\r\n",
            "@>>received.txt echo ordinary:%~1\r\n@exit /b 23\r\n",
            ":managed\r\n@>>received.txt echo managed:%~3\r\n@exit /b 23\r\n",
        )).unwrap();
        let system_root = std::env::var("SystemRoot").unwrap();
        let system32 = Path::new(&system_root).join("System32");
        let powershell = system32.join("WindowsPowerShell/v1.0/powershell.exe");
        let runtime = Path::new(env!("CARGO_MANIFEST_DIR")).join("defaults/mods/session-recovery/runtime.mjs");
        let entry = Descriptor { enabled: true, node, runtime: runtime.to_string_lossy().into_owned(), db: fixture.join("recovery.sqlite").to_string_lossy().into_owned() };
        let receiver = fixture.join("received.txt");
        let env = |command: &mut std::process::Command| {
            command.env_clear().current_dir(&fixture)
                .env("SystemRoot", &system_root).env("ComSpec", system32.join("cmd.exe"))
                .env("Path", &shell_bin).env("PATHEXT", ".CMD;.BAT;.EXE")
                .env("HC_SESSION", "kavex-cmd-boundary-fixture").env("HC_TERMINAL_ID", "t-fixture")
                .env("HOME", &fixture).env("USERPROFILE", &fixture).env("APPDATA", &fixture).env("LOCALAPPDATA", &fixture)
                .env("HERDR_APP_HOME", &fixture).env("TEMP", &fixture).env("TMP", &fixture)
                .env("KAVEX_FIXTURE_LAUNCHER", &launcher).env("KAVEX_RECOVERY_DB", &entry.db);
        };
        let status = || {
            let mut command = crate::spawn::command(&entry.node);
            env(&mut command);
            let reply = command.args([entry.runtime.as_str(), "status", "fixture-core"]).output().unwrap();
            assert!(reply.status.success(), "{}", String::from_utf8_lossy(&reply.stderr));
            serde_json::from_slice::<Value>(&reply.stdout).unwrap()
        };
        let run = |script: &str| {
            let guard = "$selected = Microsoft.PowerShell.Core\\Get-Command -Name 'pi.cmd'; \
                         if ($selected.Path -cne $env:KAVEX_FIXTURE_LAUNCHER -or \
                             $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { exit 77 }";
            let command = format!("{guard}; {script}; exit $LASTEXITCODE");
            let mut shell = crate::spawn::command(&powershell);
            env(&mut shell);
            shell.envs(entry.launch("fixture-core", "0".repeat(32), "pi", &[]).env);
            let result = shell.args(["-NoLogo", "-NoProfile", "-Command", &command]).output().unwrap();
            assert_eq!(result.status.code(), Some(23), "{}", String::from_utf8_lossy(&result.stderr));
        };

        let shell_overhead = format!("{} /d /v:off /s /c \"\"{}\" \"\"\"", system32.join("cmd.exe").display(), launcher.display());
        let task = "x".repeat(8192 - shell_overhead.encode_utf16().count());
        let original = ["pi.cmd".into(), task.clone()];
        assert_eq!(status()["invocations"], json!([]));
        run(&crate::programs::powershell_line(&original));
        assert_eq!(std::fs::read_to_string(&receiver).unwrap().trim_end(), format!("ordinary:{task}"));
        std::fs::remove_file(&receiver).unwrap();
        let launch = |argv| powershell_start(&entry.launch("fixture-core", "0".repeat(32), "pi", argv).argv);
        run(&launch(&original));
        assert_eq!(std::fs::read_to_string(&receiver).unwrap().trim_end(), format!("ordinary:{task}"));
        assert_eq!(status()["invocations"], json!([]));
        std::fs::remove_file(&receiver).unwrap();

        run(&launch(&["pi.cmd".into(), "short".into()]));
        assert_eq!(std::fs::read_to_string(&receiver).unwrap().trim_end(), "managed:short");
        assert_eq!(status()["invocations"].as_array().unwrap().len(), 1);
        std::fs::remove_dir_all(&fixture).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn oversized_managed_powershell_keeps_the_long_task_on_the_ordinary_path() {
        let Ok(node) = crate::spawn::command("node.exe")
            .args(["-p", "process.execPath"]).output() else { return };
        assert!(node.status.success());
        let node = String::from_utf8(node.stdout).unwrap().trim().to_owned();
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let fixture = std::env::temp_dir().join(format!("kavex-recovery-long-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&fixture).unwrap();
        let runtime = fixture.join("runtime.mjs");
        let receiver = fixture.join("receiver.mjs");
        std::fs::write(&runtime, "console.log(JSON.stringify({ok:true,agent:'pi'}))").unwrap();
        std::fs::write(&receiver, "console.log(JSON.stringify(process.argv.slice(2)))").unwrap();
        let entry = Descriptor {
            enabled: true,
            node: node.clone(),
            runtime: runtime.to_string_lossy().into_owned(),
            db: fixture.join("recovery.sqlite").to_string_lossy().into_owned(),
        };
        let task = r"foo\bar\baz".repeat(1400);
        let original = vec![node, receiver.to_string_lossy().into_owned(), task.clone()];
        let short = [original[0].clone(), original[1].clone(), "short task".into()];
        let accepts_short = entry.probe("fixture-core", &short, &fixture).is_some();
        let accepts_long = entry.probe("fixture-core", &original, &fixture).is_some();
        let start = |script: &str| crate::spawn::command("powershell.exe")
            .args(["-NoLogo", "-NoProfile", "-Command", script]).current_dir(&fixture).output();
        let unbounded = entry.launch("fixture-core", "0".repeat(32), "pi", &original);
        let oversized = start(&powershell_start(&unbounded.argv));
        let ordinary = start(&crate::programs::powershell_line(&original));
        std::fs::remove_file(&runtime).unwrap();
        std::fs::remove_file(&receiver).unwrap();
        std::fs::remove_dir(&fixture).unwrap();

        assert!(accepts_short, "the synthetic helper must accept an eligible launch");
        assert_eq!(oversized.unwrap_err().raw_os_error(), Some(206));
        let reply = ordinary.expect("Windows can start the ordinary launch");
        assert!(reply.status.success(), "{}", String::from_utf8_lossy(&reply.stderr));
        let received: Vec<String> = serde_json::from_slice(&reply.stdout).unwrap();
        assert_eq!(received, [task]);
        assert!(!accepts_long, "decline the oversized managed wrapper before terminal.run");
    }

    #[cfg(windows)]
    #[test]
    fn powershell_limit_includes_utf16_and_command_line_escaping() {
        let budget = WINDOWS_COMMAND_LIMIT - POWERSHELL_PREFIX_BUDGET - 2;
        let prefix = "x".repeat(budget - 2);
        assert!(powershell_command_fits(&format!("{prefix}😀")));
        assert!(!powershell_command_fits(&format!("{prefix}😀x")));
        let prefix = "x".repeat(budget - 4);
        assert!(powershell_command_fits(&format!("{prefix}\\\"")));
        assert!(!powershell_command_fits(&format!("{prefix}\\\\\"")));
    }

    #[test]
    fn posix_shell_keeps_the_users_function_and_its_task() {
        #[cfg(unix)]
        let shell = Path::new("/bin/sh");
        #[cfg(windows)]
        let shell = Path::new("C:/Program Files/Git/bin/sh.exe");
        if !shell.is_file() {
            return;
        }
        let task = "a 'quoted' task; $(not-a-command)";
        let script = format!("pi() {{ printf 'user function: %s\\n' \"$1\"; }}; {POSIX_START}");
        let reply = crate::spawn::command(shell).args([
            "-c", &script, "sh", "printf", "managed", "start", "pi", "--", "pi", task,
        ]).output().unwrap();
        assert!(reply.status.success(), "{}", String::from_utf8_lossy(&reply.stderr));
        assert_eq!(String::from_utf8_lossy(&reply.stdout).trim(), format!("user function: {task}"));
    }

    fn posix_shell() -> Option<&'static Path> {
        #[cfg(unix)]
        let shell = Path::new("/bin/sh");
        #[cfg(windows)]
        let shell = Path::new("C:/Program Files/Git/bin/sh.exe");
        shell.is_file().then_some(shell)
    }

    // The helper words stand in for Node: printf shows the argv the helper gets.
    fn helper_lines(stdout: &[u8]) -> Vec<String> {
        String::from_utf8_lossy(stdout).lines().map(str::to_owned).collect()
    }

    #[test]
    fn posix_shell_hands_the_resolved_program_and_its_task_to_the_helper() {
        let Some(shell) = posix_shell() else { return };
        let task = "a 'quoted' task; $(not-a-command)";
        let reply = crate::spawn::command(shell).args([
            "-c", POSIX_START, "sh", "printf", "%s\\n", "start", "pi", "--", "sh", task,
        ]).output().unwrap();
        assert!(reply.status.success(), "{}", String::from_utf8_lossy(&reply.stderr));
        let lines = helper_lines(&reply.stdout);
        assert_eq!(lines[..3], ["start", "pi", "--"]);
        assert!(lines[3].starts_with('/') && lines[3].ends_with("sh"), "{lines:?}");
        assert_eq!(lines[4..], [task]);
    }

    #[test]
    fn fish_hands_the_resolved_program_to_the_helper_and_leaves_functions_alone() {
        let Some(fish) = ["/usr/bin/fish", "/bin/fish", "/usr/local/bin/fish", "/opt/homebrew/bin/fish"]
            .into_iter().map(Path::new).find(|path| path.is_file()) else { return };
        let task = "a 'quoted' task; (not-a-command)";
        // As launched: `fish -ic <script> <fish> <helper words> <program> <task>`.
        let run = |script: &str, program: &str| crate::spawn::command(fish).args([
            "-c", script, "fish", "printf", "%s\\n", "start", "pi", "--", program, task,
        ]).output().unwrap();

        let reply = run(FISH_START, "sh");
        assert!(reply.status.success(), "{}", String::from_utf8_lossy(&reply.stderr));
        let lines = helper_lines(&reply.stdout);
        assert_eq!(lines[..3], ["start", "pi", "--"]);
        assert!(lines[3].starts_with('/') && lines[3].ends_with("sh"), "{lines:?}");
        assert_eq!(lines[4..], [task]);

        // Fish launches never run functions (`command`), managed or not.
        let reply = run(&format!("function kavex_fixture_agent; echo function; end; {FISH_START}"), "kavex_fixture_agent");
        assert!(!reply.status.success());
        assert!(!String::from_utf8_lossy(&reply.stdout).contains("start"));
    }

    #[test]
    fn a_direct_managed_launch_exits_with_the_agent_and_leaves_no_shell() {
        let Some(shell) = posix_shell() else { return };
        let shell = shell.to_string_lossy();
        // The helper is `sh -c 'exit 7'`: the pane's program ends with its code.
        let run = posix_direct_argv(&shell, ["sh", "-c", "exit 7", "pi", "--", "sh"].map(str::to_owned).to_vec());
        assert_eq!(run[1..4], ["-c", POSIX_START, "sh"]);
        assert!(!run[2].contains("exec"));
        let reply = crate::spawn::command(&run[0]).args(&run[1..]).output().unwrap();
        assert_eq!(reply.status.code(), Some(7), "{}", String::from_utf8_lossy(&reply.stderr));
    }

    #[cfg(windows)]
    #[test]
    fn a_direct_managed_powershell_launch_exits_with_the_agent_and_leaves_no_shell() {
        let Ok(node) = crate::spawn::command("node.exe")
            .args(["-p", "process.execPath"]).output() else { return };
        assert!(node.status.success());
        let node = String::from_utf8(node.stdout).unwrap().trim().to_owned();
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let fixture = std::env::temp_dir().join(format!("kavex-recovery-direct-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&fixture).unwrap();
        let runtime = fixture.join("runtime.mjs");
        std::fs::write(&runtime, "process.exit(7)").unwrap();
        let argv = [node.clone(), runtime.to_string_lossy().into_owned(), "start".into(), "pi".into(), "--".into(), node];
        let run = direct_argv(argv.to_vec());
        let reply = crate::spawn::command(&run[0]).args(&run[1..]).current_dir(&fixture).output().unwrap();
        std::fs::remove_file(&runtime).unwrap();
        std::fs::remove_dir(&fixture).unwrap();
        assert!(!run.iter().any(|word| word == "-NoExit"));
        assert_eq!(reply.status.code(), Some(7), "{}", String::from_utf8_lossy(&reply.stderr));
    }

    #[cfg(windows)]
    #[test]
    fn powershell_51_still_starts_a_script_launcher_whose_task_managed_capture_declines() {
        let Ok(node) = crate::spawn::command("node.exe")
            .args(["-e", "require('node:sqlite'); console.log(process.execPath)"]).output() else { return };
        if !node.status.success() { return; } // The runtime requires Node with SQLite.
        let node = String::from_utf8(node.stdout).unwrap().trim().to_owned();
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let fixture = std::env::temp_dir().join(format!("kavex-recovery-ps1-{}-{stamp}", std::process::id()));
        let bin = fixture.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        // The shell picks this script and hands the launch to the helper. Managed
        // capture declines a quote or a trailing backslash: a script shim can pass
        // them on with Windows PowerShell's legacy native quoting.
        let launcher = bin.join("pi.ps1");
        std::fs::write(&launcher, concat!(
            "if ($args[0] -eq '--version') { '1.7.0'; exit 0 }\r\n",
            "Add-Content -LiteralPath (Join-Path $PSScriptRoot '..\\received.txt') -Value ($args -join ' | ')\r\n",
            "exit 23\r\n",
        )).unwrap();
        let system_root = std::env::var("SystemRoot").unwrap();
        let system32 = Path::new(&system_root).join("System32");
        let powershell = system32.join("WindowsPowerShell/v1.0/powershell.exe");
        let runtime = Path::new(env!("CARGO_MANIFEST_DIR")).join("defaults/mods/session-recovery/runtime.mjs");
        let entry = Descriptor { enabled: true, node, runtime: runtime.to_string_lossy().into_owned(), db: fixture.join("recovery.sqlite").to_string_lossy().into_owned() };
        let receiver = fixture.join("received.txt");
        let env = |command: &mut std::process::Command| {
            command.env_clear().current_dir(&fixture)
                .env("SystemRoot", &system_root).env("ComSpec", system32.join("cmd.exe"))
                .env("Path", &bin).env("PATHEXT", ".CMD;.BAT;.EXE")
                .env("HC_SESSION", "kavex-ps1-boundary-fixture").env("HC_TERMINAL_ID", "t-fixture")
                .env("HOME", &fixture).env("USERPROFILE", &fixture).env("APPDATA", &fixture).env("LOCALAPPDATA", &fixture)
                .env("HERDR_APP_HOME", &fixture).env("TEMP", &fixture).env("TMP", &fixture)
                // The helper's own PowerShell runs the script for its version check.
                .env("PSExecutionPolicyPreference", "Bypass")
                .env("KAVEX_RECOVERY_DB", &entry.db);
        };
        let status = || {
            let mut command = crate::spawn::command(&entry.node);
            env(&mut command);
            let reply = command.args([entry.runtime.as_str(), "status", "fixture-core"]).output().unwrap();
            assert!(reply.status.success(), "{}", String::from_utf8_lossy(&reply.stderr));
            serde_json::from_slice::<Value>(&reply.stdout).unwrap()
        };
        let run = |argv: &[String]| {
            let guard = "$selected = Microsoft.PowerShell.Core\\Get-Command -Name 'pi'; \
                         if ($selected.CommandType -ne 'ExternalScript' -or \
                             $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { exit 77 }";
            let start = powershell_start(&entry.launch("fixture-core", "0".repeat(32), "pi", argv).argv);
            let mut shell = crate::spawn::command(&powershell);
            env(&mut shell);
            shell.envs(entry.launch("fixture-core", "0".repeat(32), "pi", &[]).env);
            let result = shell.args(["-NoLogo", "-NoProfile", "-Command", &format!("{guard}; {start}; exit $LASTEXITCODE")])
                .output().unwrap();
            assert_eq!(result.status.code(), Some(23), "{}", String::from_utf8_lossy(&result.stderr));
            let received = std::fs::read_to_string(&receiver).unwrap();
            std::fs::remove_file(&receiver).unwrap();
            received.trim_end().to_owned()
        };

        assert_eq!(status()["invocations"], json!([]));
        assert_eq!(run(&["pi".into(), "a \"quoted\" task".into(), "tail \\".into()]), "a \"quoted\" task | tail \\");
        assert_eq!(status()["invocations"], json!([]));
        std::fs::remove_dir_all(&fixture).unwrap();
    }
}
