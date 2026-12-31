//! The Python behaviour that shows in results. Expected values are Python 3.14's.
mod common;

use serde_json::{Value, json};
use tenet::py;

#[test]
fn values_are_written_as_python_writes_them() {
    let cases = [
        (json!(true), "true", "True"),
        (json!(null), "null", "None"),
        (json!(1.0), "1.0", "1.0"),
        (json!(1e16), "1e+16", "1e+16"),
        (json!(1e-5), "1e-05", "1e-05"),
        (json!(0.0001), "0.0001", "0.0001"),
        (json!(-0.0), "-0.0", "-0.0"),
        (json!(123456.75), "123456.75", "123456.75"),
        (json!("a'b"), r#""a'b""#, r#""a'b""#),
        (json!("a'\"b"), r#""a'\"b""#, r#"'a\'"b'"#),
        (
            json!("é\n\u{2028}\u{7f}\u{e0001}\u{a0}"),
            r#""\u00e9\n\u2028\u007f\udb40\udc01\u00a0""#,
            r#"'é\n\u2028\x7f\U000e0001\xa0'"#,
        ),
        (
            json!(["x", 1, {"k": null}]),
            r#"["x", 1, {"k": null}]"#,
            "['x', 1, {'k': None}]",
        ),
        (json!({}), "{}", "{}"),
    ];
    for (value, dumped, repr) in cases {
        assert_eq!(py::dumps(&value, None), dumped);
        assert_eq!(py::repr(&value), repr);
    }
    assert_eq!(py::string(&json!("a'b")), "a'b");
    assert_eq!(py::string(&json!([1.5, "a"])), "[1.5, 'a']");
}

#[test]
fn json_is_dumped_with_an_indent_as_python_does() {
    let value: Value = json!({"a": [1, 2.5, "é😀\u{7f}\u{8}"], "b": {}, "c": []});
    assert_eq!(
        py::dumps(&value, None),
        r#"{"a": [1, 2.5, "\u00e9\ud83d\ude00\u007f\b"], "b": {}, "c": []}"#
    );
    assert_eq!(
        py::dumps(&value, Some(2)),
        "{\n  \"a\": [\n    1,\n    2.5,\n    \"\\u00e9\\ud83d\\ude00\\u007f\\b\"\n  ],\n  \"b\": {},\n  \"c\": []\n}"
    );
}

#[test]
fn a_line_for_a_terminal_holds_no_commands() {
    for (given, expected) in [
        ("::x", ": :x"),
        ("  ::x", "  : :x"),
        ("a##[b", "a## [b"),
        ("a\tb", "a b"),
        ("a::b", "a::b"),
    ] {
        assert_eq!(py::shown(given), expected);
    }
}

#[test]
fn a_file_is_read_and_split_into_lines_as_python_does() {
    let file = common::scratch().join("f");
    std::fs::write(&file, b"a\xff\r\nb\rc").unwrap();
    assert_eq!(py::read_text(&file).unwrap(), "a\nb\nc");
    assert_eq!(
        py::lines("1\n2\x0b3\x0c4\x1c5\u{85}6\u{2028}7\r\n8\u{2029}\n").collect::<Vec<_>>(),
        ["1", "2", "3", "4", "5", "6", "7", "8", ""]
    );
    assert_eq!(py::lines("a\n").collect::<Vec<_>>(), ["a"]);
    assert_eq!(py::lines("").count(), 0);
}
