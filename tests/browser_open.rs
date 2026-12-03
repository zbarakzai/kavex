use std::process::Command;

#[test]
fn browser_open_is_an_app_command() {
    let output = Command::new(env!("CARGO_BIN_EXE_kavex"))
        .arg("commands")
        .output()
        .unwrap();
    assert!(output.status.success());
    let commands: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(
        commands
            .as_array()
            .unwrap()
            .iter()
            .any(|command| command["name"] == "browser.open"),
        "an agent can discover how to open the Browser preview"
    );
}
