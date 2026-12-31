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

fn pattern(text: &str) -> py::re::Pattern {
    py::re::Pattern::new(text).unwrap_or_else(|e| panic!("{text}: {e}"))
}

/// Each was checked with Python 3.14's `re.search`.
#[test]
fn patterns_match_what_python_matches() {
    let cases: &[(&str, &[&str], &[&str])] = &[
        (
            r"^\s*(from|import)\s+(src\.)?db\b",
            &["from db import x", " import src.db"],
            &["import dbx"],
        ),
        (r"audit_log\(", &["audit_log(x)"], &["audit_log x"]),
        (r"@require_auth", &["@require_auth"], &["require_auth"]),
        (
            r"(?i)(?<![a-z0-9_])verify\s*=\s*false\b",
            &["VERIFY = False", "x.verify=false)"],
            &["averify=false", "verify=falsey"],
        ),
        (
            r"AccountKey=(?!abc)[A-Za-z0-9+/]{3}=",
            &["AccountKey=zzz="],
            &["AccountKey=abc="],
        ),
        (r"[[]", &["["], &["a"]),
        (r"[a&&b]", &["&", "a"], &["c"]),
        (r"[[:alpha:]]", &["a]", "[]"], &["b]"]),
        (r"[]a]", &["]", "a"], &["b"]),
        (r"[^]a]", &["b"], &["]", "a"]),
        (r"[a-]", &["-", "a"], &["b"]),
        (r"[\d\S\n]", &["1", "x", "\n"], &[" "]),
        (r"x$", &["x", "x\n", "ax"], &["x\n\n", "xa"]),
        (r"(?m)x$", &["x\ny"], &["xy"]),
        (r"(?m)^y", &["x\ny"], &["xy"]),
        (r"^y", &["y"], &["x\ny"]),
        (r"x\Z", &["x"], &["x\n"]),
        (r"a.b", &["a\rb"], &["a\nb"]),
        (r"(?s)a.b", &["a\nb"], &[]),
        (r"\s", &["\x1c", "\u{a0}"], &["x"]),
        (r"\w", &["²", "é", "_"], &["\u{301}", "‿", "-"]),
        (r"\W", &["\u{301}"], &["²"]),
        (
            r"\bfoo\b",
            &["foo", "a foo.", "\u{301}foo"],
            &["foo²", "xfoo"],
        ),
        (r"\Bfoo", &["xfoo"], &[" foo"]),
        (r"^a{,2}$", &["", "aa"], &["aaa"]),
        (r"^a{2,}$", &["aaa"], &["a"]),
        (r"^a{,}$", &["aaaa"], &["b"]),
        (r"a{x}", &["a{x}"], &["ax"]),
        (r"^{$", &["{"], &[]),
        (r"(?P<n>a)(?P=n)", &["aa"], &["ab"]),
        (r"(a)b\1", &["aba"], &["abb"]),
        (r"(?i)kiss", &["KİSS", "\u{212a}ıſs"], &["kis"]),
        (r"(?i)^[a-z]+$", &["İı\u{212a}ſ"], &["é"]),
        (r"(?i:a)b", &["Ab"], &["aB"]),
        (r"(?x) a \  b  # c", &["a b"], &["ab"]),
        (r"a(?#no)b", &["ab"], &["a"]),
        (r"a*+a", &[], &["aaa"]),
        (r"(?>a*)a", &[], &["aaa"]),
        (r"\101\x42\u0043\U00000044\0", &["ABCD\0"], &[]),
    ];
    for (text, yes, no) in cases {
        let compiled = pattern(text);
        for line in *yes {
            assert!(
                compiled.search(line).unwrap(),
                "{text} should match {line:?}"
            );
        }
        for line in *no {
            assert!(
                !compiled.search(line).unwrap(),
                "{text} should not match {line:?}"
            );
        }
    }
}

#[test]
fn a_pattern_python_cannot_read_is_refused() {
    for text in [
        "(?z)",
        r"\q",
        r"[\q]",
        "(a",
        "a)",
        "[a",
        "[]",
        "*a",
        "a**",
        "^*",
        r"(?<=a+)b",
        r"(?<=a|bb)c",
        r"\1(a)",
        r"(a\1)",
        "(?P<n>a)(?P<n>b)",
        "(?P=n)",
        "(?P<1>a)",
        "[z-a]",
        "a{2,1}",
        "a(?i)b",
        r"[\w-z]",
        "(?L)a",
        "\\",
    ] {
        assert!(
            py::re::Pattern::new(text).is_err(),
            "{text} should be refused"
        );
    }
}

#[test]
fn a_search_that_gives_up_says_so() {
    let line = "a".repeat(60) + "!";
    assert!(pattern(r"^(a|a)*(?=b)b").search(&line).is_err());
}

#[test]
fn every_match_is_found_with_its_place() {
    let routes = [py::re::escape("@app.get("), py::re::escape("@app.post(")].join("|");
    assert_eq!(
        pattern(&routes)
            .finditer("@app.get(x)\n@app.post(y) app.get(")
            .unwrap(),
        [(0, "@app.get("), (12, "@app.post(")]
    );
}

#[test]
fn every_pattern_of_the_control_library_is_read() {
    let examples = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../controls/examples");
    let mut read = 0;
    for file in std::fs::read_dir(examples).unwrap() {
        let control: Value =
            serde_json::from_str(&std::fs::read_to_string(file.unwrap().path()).unwrap()).unwrap();
        for check in control["config"]["enforcement"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if let Some(regex) = check["regex"].as_str() {
                pattern(regex).search("x = 1").unwrap();
                read += 1;
            }
        }
    }
    assert!(read >= 5, "only {read}");
}

fn tree() -> std::path::PathBuf {
    let dir = common::scratch();
    for file in [
        ".env",
        "x.py",
        "a/b/.env",
        "a/b/c.py",
        "a/d.txt",
        "src/s.py",
        "src/deep/t.py",
        ".hid/h.py",
        "o/real.py",
        "[z].py",
    ] {
        let path = dir.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }
    dir
}

fn found(dir: &std::path::Path, pattern: &str) -> Vec<String> {
    py::files::glob(dir, pattern)
        .unwrap()
        .iter()
        .map(|p| {
            p.strip_prefix(dir)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/")
        })
        .collect()
}

#[test]
fn files_are_found_as_pathlib_finds_them() {
    let dir = tree();
    for (pattern, expected) in [
        ("*.py", "[z].py x.py"),
        ("src/**", "src src/deep src/deep/t.py src/s.py"),
        ("src/**/*.py", "src/deep/t.py src/s.py"),
        ("**/.env", ".env a/b/.env"),
        ("?.py", "x.py"),
        ("[!a]*", ".env .hid [z].py o src x.py"),
        ("**/real.py", "o/real.py"),
        ("src/", "src"),
        ("a/../x.py", "a/../x.py"),
        ("nope", ""),
        ("[[]z].py", "[z].py"),
        ("**/b/**", "a/b a/b/.env a/b/c.py"),
        ("./src/*.py", "src/s.py"),
    ] {
        assert_eq!(found(&dir, pattern).join(" "), expected, "{pattern}");
    }
    for refused in ["/etc/*", "", "."] {
        assert!(py::files::glob(&dir, refused).is_err(), "{refused}");
    }
}

#[cfg(unix)]
#[test]
fn links_are_listed_and_a_loop_ends() {
    use std::os::unix::fs::symlink;
    let dir = tree();
    symlink("o", dir.join("linked")).unwrap();
    symlink("..", dir.join("a/loop")).unwrap();
    symlink("x.py", dir.join("lf.py")).unwrap();
    for (pattern, expected) in [
        ("*.py", "[z].py lf.py x.py"),
        (
            "**/*",
            ".env .hid .hid/h.py [z].py a a/b a/b/.env a/b/c.py a/d.txt a/loop lf.py linked o o/real.py src src/deep src/deep/t.py src/s.py x.py",
        ),
        ("linked/*.py", "linked/real.py"),
        ("*/real.py", "linked/real.py o/real.py"),
        ("**/real.py", "o/real.py"),
        ("a/loop/x.py", "a/loop/x.py"),
    ] {
        assert_eq!(found(&dir, pattern).join(" "), expected, "{pattern}");
    }
    let mut seen = Vec::new();
    py::files::walk(
        &dir,
        &mut |top, dirs, names| {
            let top = top.strip_prefix(&dir).unwrap().display().to_string();
            seen.push(format!("{top}: {dirs:?} {}", names.len()));
        },
        &mut |_| {},
    );
    // A linked folder is named but not gone into.
    assert_eq!(seen[0], r#": [".hid", "a", "linked", "o", "src"] 4"#);
    assert_eq!(seen.iter().filter(|s| s.starts_with("linked")).count(), 0);
}

#[test]
fn names_are_matched_as_purepath_match_and_fnmatch_do() {
    use py::files::{fnmatch, matches};
    for (rel, pattern, expected) in [
        ("a/b/c.py", "b/*.py", true),
        ("a/b/c.py", "a/*.py", false),
        ("a/b/c.py", "*.py", true),
        ("a/b/c.py", "**/*.py", true),
        ("c.py", "**/c.py", false),
        ("a/b/c.py", "a/**/c.py", true),
        ("a/x/b/c.py", "a/**/c.py", false),
        ("a/b/c.py", "/a/b/c.py", false),
        ("a/b/c.py", "b/", false),
        ("a/.env", ".env*", true),
        ("a/b.py", "[!x].py", true),
        ("a/b.py", "[z-a].py", false),
        ("a/-", "[a-]", true),
    ] {
        assert_eq!(matches(rel, pattern), Ok(expected), "{rel} {pattern}");
    }
    assert!(matches("a", "").is_err());
    assert!(fnmatch("test_x.py", "test_*.py"));
    assert!(!fnmatch("Test_x.py", "test_*.py"));
    assert!(fnmatch("a[b", "a[b"));
    assert!(fnmatch("-", "[a-c-]"));
}
