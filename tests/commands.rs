use std::process::Command;

fn unused_app_home() -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "kavex-commands-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
    ))
}

#[test]
fn commands_need_no_window_or_app_home() {
    let home = unused_app_home();
    let output = Command::new(env!("CARGO_BIN_EXE_kavex"))
        .arg("commands")
        .env("HERDR_APP_HOME", &home)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let commands: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let commands = commands.as_array().unwrap();
    assert!(!commands.is_empty());
    assert!(commands.iter().any(|c| c["name"] == "pane.split"));
    assert!(!commands.iter().any(|c| c["name"] == "app.feedback"));
    for command in commands {
        assert!(command["name"].is_string());
        assert!(command["about"].is_string());
        assert!(command["args"].is_array());
    }
    assert!(!home.exists(), "listing commands must not initialize an app home");
}

#[test]
fn retired_feedback_command_cannot_create_a_draft() {
    let home = unused_app_home();
    let output = Command::new(env!("CARGO_BIN_EXE_kavex"))
        .args(["feedback", "test message"])
        .env("HERDR_APP_HOME", &home)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    assert!(!home.exists());
}
