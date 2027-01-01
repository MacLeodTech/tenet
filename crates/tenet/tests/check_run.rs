//! One run of the checks on a design (`run` of `pipeline.mjs`), and what is written from it.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use tenet::check;
use tenet::design::load::Options;
use tenet::report::{self, Style};
use tenet::write;

mod common;

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn run(file: &Path) -> check::Outcome {
    let options = Options {
        offline: false,
        ..Options::default()
    };
    let Ok(outcome) = check::run(file, &options, &check::Against::Design, &mut |_, _| Ok(()))
    else {
        panic!("{} was not checked", file.display());
    };
    outcome
}

fn recorded(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

#[test]
fn findings_match_today() {
    for (design, expected) in [
        (
            root().join("examples/order-system.tenet.yaml"),
            include_str!("data/run/order-system.findings.json"),
        ),
        (
            root().join("examples/order-system-standards.tenet.yaml"),
            include_str!("data/run/order-system-standards.findings.json"),
        ),
        (
            root().join("crates/tenet/tests/data/run/waived.tenet.yaml"),
            include_str!("data/run/waived.findings.json"),
        ),
    ] {
        let outcome = run(&design);
        assert_eq!(
            Value::Array(outcome.findings.clone()),
            recorded(expected),
            "{}",
            design.display()
        );
        assert_eq!(
            report::format(&outcome.findings, Style::Json),
            expected.trim_end(),
            "{}",
            design.display()
        );
        assert!(outcome.ran);
    }
}

fn design(text: &str) -> PathBuf {
    let file = common::scratch().join("shop.tenet.yaml");
    std::fs::write(&file, text).unwrap();
    file
}

const SMALL: &str = "nodes:\n  a: {type: service}\n";

#[test]
fn the_draft_comes_first_and_the_architecture_is_named() {
    let file = design(SMALL);
    let mut drafts = Vec::new();
    let options = Options::default();
    let Ok(outcome) = check::run(
        &file,
        &options,
        &check::Against::Design,
        &mut |arch, svg| {
            drafts.push((arch.clone(), svg.to_string()));
            Ok(())
        },
    ) else {
        panic!("not checked");
    };
    assert_eq!(drafts.len(), 1);
    assert!(drafts[0].1.contains("Design not checked"));
    assert!(outcome.svg.contains("All design checks pass"));
    assert_eq!(
        outcome.arch["$id"],
        "https://example.invalid/shop.architecture.json"
    );
}

#[test]
fn a_check_that_cannot_run_says_so() {
    let outcome = run(&design(&format!("pattern: ./missing.json\n{SMALL}")));
    assert!(!outcome.ran);
    let said = outcome
        .findings
        .iter()
        .find(|f| f["source"] == "validate")
        .unwrap();
    assert!(
        said["message"]
            .as_str()
            .unwrap()
            .starts_with("validate did not run: "),
        "{said}"
    );
    assert!(outcome.svg.contains("validate did not run"));
    assert!(!outcome.svg.contains("All design checks pass"));
}

#[test]
fn a_line_for_a_terminal_cannot_command_or_hide() {
    let findings = [
        json!({"severity": "error", "element": "##[error]x", "control": null,
        "message": "a\n::warning::b \u{202E}c \u{1b}[2J", "file": null, "line": null}),
    ];
    let text = report::format(&findings, Style::Text);
    assert_eq!(text, "ERROR    ## [error]x  a ::warning::b [U+202E]c  [2J");
    assert_eq!(report::format(&[], Style::Text), "No problems found");
    assert_eq!(report::format(&[], Style::Json), "[]");
    assert_eq!(report::terminal("  ::error::x"), "  : :error::x");
}

#[test]
fn a_markdown_report_holds_hostile_text_as_text() {
    let hostile =
        "![i](https://x.invalid/p) <img> &#x202E; **bold** `code` ~~gone~~ \u{202E}live snake_case";
    let findings = [
        json!({"severity": "error", "element": hostile, "control": "c", "message": hostile,
        "file": "a.tf", "line": 3}),
    ];
    let text = report::format(&findings, Style::Markdown);
    let cell = r"!\[i\](https://x.invalid/p) \<img\> \&#x202E; \*\*bold\*\* \`code\` \~\~gone\~\~ \[U+202E\]live snake_case";
    assert_eq!(
        text,
        format!(
            "| Severity | Element | Control | Finding | Where |\n|---|---|---|---|---|\n| error | {cell} | c | {cell} | a.tf:3 |"
        )
    );
}

#[test]
fn a_joiner_between_letters_that_need_it_is_left_alone() {
    let persian = "\u{645}\u{6CC}\u{200C}\u{62E}";
    assert_eq!(report::terminal(persian), persian);
    assert_eq!(report::terminal("a\u{200C}b"), "a[U+200C]b");
}

#[cfg(unix)]
#[test]
fn a_link_is_replaced_not_followed() {
    let folder = common::scratch();
    let (victim, link) = (folder.join("victim"), folder.join("link"));
    std::fs::write(&victim, "keep").unwrap();
    std::os::unix::fs::symlink(&victim, &link).unwrap();
    write::own(&link, b"new").unwrap();
    assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep");
    assert_eq!(std::fs::read_to_string(&link).unwrap(), "new");
}

#[test]
fn files_are_named_after_the_design() {
    for name in ["x.yaml", "x.tenet.yaml", "x.TENET.YML"] {
        let file = Path::new("designs").join(name);
        assert_eq!(
            write::beside(&file, ".svg"),
            Path::new("designs").join("x.svg"),
            "{name}"
        );
    }
}

#[test]
fn a_very_long_name_does_not_stop_a_markdown_report() {
    let long = "a_".repeat(1_000_000);
    let out = tenet::report::markdown(&long);
    assert_eq!(
        out.len(),
        long.len() + 1,
        "only the last underscore is escaped"
    );
    assert!(out.ends_with("a\\_"));
    assert_eq!(tenet::report::markdown("a__b_ _c"), "a\\__b\\_ \\_c");
    let plain = "a".repeat(1_500_000);
    assert_eq!(tenet::report::markdown(&plain), plain);
}
