use std::process::Command;

fn tenet(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn no_command_prints_usage_and_exits_2() {
    let out = tenet(&[]);
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("usage:"));
}
