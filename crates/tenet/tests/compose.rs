//! Compose projects as tenet's Python tools read them. Expected values are PyYAML's and theirs.
mod common;

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tenet::{compose, yaml11};

fn yaml(text: &str) -> Value {
    yaml11::load(text).unwrap_or_else(|e| panic!("{text}: {e:?}"))
}

#[test]
fn values_are_those_of_yaml_1_1() {
    assert_eq!(
        yaml("a: yes\nb: off\nc: 22:22\nd: 010\ne: 0o10\nf: 1_000\ng: 2026-01-02\nh: ~\ni: 1e3\n"),
        json!({"a": true, "b": false, "c": 1342, "d": 8, "e": "0o10", "f": 1000,
               "g": "2026-01-02", "h": null, "i": "1e3"})
    );
    assert_eq!(
        yaml("j: 1.0e+3\nk: 0x1A\nl: 0b11\nm: 190:20:30.15\no: \"yes\"\np: !!str 1\nq: y\nr: .5\n"),
        json!({"j": 1000.0, "k": 26, "l": 3, "m": 685230.15, "o": "yes", "p": "1", "q": "y", "r": 0.5})
    );
    assert_eq!(
        yaml("n: 2026-01-02 3:04:05.5 +1:30"),
        json!({"n": "2026-01-02 03:04:05.500000+01:30"})
    );
    assert_eq!(
        yaml("1: a\ntrue: b\nnull: c"),
        json!({"1": "a", "True": "b", "None": "c"})
    );
    assert_eq!(yaml("!!set {a, b}"), json!({"a": null, "b": null}));
    assert_eq!(yaml(""), json!(null));
    assert_eq!(yaml("a: 1\na: 2"), json!({"a": 2}));
}

#[test]
fn merge_keys_give_the_order_and_the_winner_python_gives() {
    let merged = yaml(
        "a: &a {x: 1, y: 2}\nb: &b {x: 9, z: 3}\nc: {<<: [*a, *b], w: 0}\nd: {<<: *a, x: 5}\n",
    );
    assert_eq!(merged["c"].to_string(), r#"{"x":1,"z":3,"y":2,"w":0}"#);
    assert_eq!(merged["d"].to_string(), r#"{"x":5,"y":2}"#);
}

#[test]
fn what_python_cannot_read_is_refused_with_its_line() {
    for (text, line) in [
        ("a: [1\n", 2),
        ("a: b\n c: d\n", 2),
        ("a: 1\n---\nb: 2\n", 2),
        ("{[1]: 2}", 1),
        ("a: *nope", 1),
        ("a: 2026-13-01", 1),
        ("a: !!python/name:os.system ''", 1),
        ("a: &a [*a]", 1),
    ] {
        let error = yaml11::load(text)
            .err()
            .unwrap_or_else(|| panic!("{text} was read"));
        assert_eq!(error.line, Some(line), "{text}");
    }
    let error = yaml11::load("x:\n  ports: !reset []").unwrap_err();
    assert_eq!(
        (error.tag.as_deref(), error.line),
        (Some("!reset"), Some(2))
    );
}

#[test]
fn aliases_that_multiply_are_refused_and_not_expanded() {
    let mut text = "a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n".to_string();
    for i in 1..12 {
        let before = vec![format!("*a{}", i - 1); 10].join(", ");
        text.push_str(&format!("a{i}: &a{i} [{before}]\n"));
    }
    assert!(yaml11::load(&text).is_err());
}

/// Why a manifest whose aliases copy too much is not read.
fn too_much(text: &str) -> String {
    let Err(error) = yaml11::load_all(text) else {
        panic!("the text was read");
    };
    error.why.unwrap_or_default()
}

#[test]
fn a_long_text_named_by_many_aliases_is_not_copied_without_end() {
    let aliases = vec!["*a"; 3_000].join(", ");
    let text = format!("a: &a {}\nb: [{aliases}]\n", "x".repeat(100_000));
    assert!(too_much(&text).contains("200 MB"), "{}", too_much(&text));
}

#[test]
fn nested_anchors_are_charged_for_the_copies_they_keep() {
    let opened: String = (0..100).map(|i| format!("&a{i} [")).collect();
    let text = format!("a: {opened}{}{}\n", "x".repeat(3_000_000), "]".repeat(100));
    assert!(too_much(&text).contains("200 MB"), "{}", too_much(&text));
}

#[test]
fn a_long_key_is_charged_too() {
    let aliases = vec!["*a"; 3_000].join(", ");
    let text = format!("a: &a {{? {} : 1}}\nb: [{aliases}]\n", "k".repeat(100_000));
    assert!(too_much(&text).contains("200 MB"), "{}", too_much(&text));
}

#[test]
fn a_compose_file_has_no_limit_on_what_its_aliases_copy() {
    let aliases = vec!["*a"; 2_100].join(", ");
    let text = format!("a: &a {}\nb: [{aliases}]\n", "x".repeat(100_000));
    let read = yaml11::load(&text).unwrap();
    assert_eq!(read["b"].as_array().unwrap().len(), 2_100);
}

#[test]
fn aliases_within_the_limit_are_read() {
    let aliases = vec!["*a"; 100].join(", ");
    let text = format!("a: &a {}\nb: [{aliases}]\n", "x".repeat(100_000));
    let read = yaml11::load_all(&text).unwrap();
    assert_eq!(read[0]["b"].as_array().unwrap().len(), 100);
}

/// A new folder holding each file named.
fn project(files: &[(&str, &str)]) -> PathBuf {
    let dir = common::scratch();
    for (name, text) in files {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    dir
}

fn load(dir: &Path) -> compose::Project {
    compose::load(&dir.join("compose.yaml")).unwrap_or_else(|e| panic!("{}", e.0))
}

fn services(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = load(dir).services.keys().cloned().collect();
    names.sort();
    names
}

fn refused(dir: &Path, words: &[&str]) -> String {
    let error = compose::load(&dir.join("compose.yaml"))
        .err()
        .expect("refused")
        .0;
    for word in words {
        assert!(error.contains(word), "{error:?} should hold {word:?}");
    }
    error
}

#[test]
fn includes_are_followed_from_the_file_that_names_them() {
    for (files, expected) in [
        (
            vec![
                (
                    "compose.yaml",
                    "include:\n  - a/compose.yaml\n  - path: b/compose.yaml\n    env_file: b/none.env\n",
                ),
                ("a/compose.yaml", "services: {x: {image: a}}"),
                ("b/compose.yaml", "services: {y: {image: b}}"),
            ],
            "x y",
        ),
        (
            vec![
                ("compose.yaml", "include: [a/compose.yaml]"),
                (
                    "a/compose.yaml",
                    "include: [../b/compose.yaml]\nservices: {x: {}}",
                ),
                ("b/compose.yaml", "services: {y: {}}"),
            ],
            "x y",
        ),
        (
            vec![
                (
                    "compose.yaml",
                    "include:\n  - path: a/compose.yaml\n    project_directory: b\n",
                ),
                ("a/compose.yaml", "include: [more.yaml]\nservices: {x: {}}"),
                ("b/more.yaml", "services: {y: {}}"),
            ],
            "x y",
        ),
        (
            vec![
                ("compose.yaml", "include: [a.yaml]\nservices: {x: {}}"),
                ("a.yaml", "include: [compose.yaml]\nservices: {y: {}}"),
            ],
            "x y",
        ),
        (
            vec![
                (
                    "compose.yaml",
                    "include:\n  - path: m.yaml\n    project_directory: a\n  - path: m.yaml\n    project_directory: b\n",
                ),
                ("m.yaml", "include: [s.yaml]"),
                ("a/s.yaml", "services: {x: {}}"),
                ("b/s.yaml", "services: {y: {}}"),
            ],
            "x y",
        ),
        (
            vec![
                ("compose.yaml", "include:\n  - path: [a/a.yaml, b/b.yaml]\n"),
                ("a/a.yaml", "services: {x: {}}"),
                ("b/b.yaml", "include: [m.yaml]"),
                ("a/m.yaml", "services: {right: {}}"),
                ("b/m.yaml", "services: {wrong: {}}"),
            ],
            "right x",
        ),
    ] {
        assert_eq!(services(&project(&files)).join(" "), expected, "{files:?}");
    }
}

#[test]
fn included_files_add_up_and_the_including_file_wins() {
    let dir = project(&[
        (
            "compose.yaml",
            "include: [a.yaml, b.yaml]\nservices: {r: {image: root}}",
        ),
        (
            "a.yaml",
            "services:\n  x: {image: a, networks: [p], ports: ['1:1'], volumes: ['/a:/a']}\n  r: {image: a}",
        ),
        (
            "b.yaml",
            "services:\n  x: {image: b, networks: {q: null}, ports: ['2:2'], volumes: ['/b:/b']}",
        ),
    ]);
    let services = load(&dir).services;
    assert_eq!(services["r"]["image"], "root");
    assert_eq!(
        services["x"],
        json!({"image": "a", "networks": ["q", "p"], "ports": ["2:2", "1:1"], "volumes": ["/b:/b", "/a:/a"]})
    );

    let dir = project(&[
        (
            "compose.yaml",
            "include:\n  - path: [c.yaml, a.yaml, b.yaml]\n",
        ),
        (
            "c.yaml",
            "services: {x: {image: c, ports: ['1:1'], volumes: ['/c:/c']}}",
        ),
        ("a.yaml", "services: {x: {image: a}}"),
        ("b.yaml", "include: [c.yaml]"),
    ]);
    assert_eq!(
        load(&dir).services["x"],
        json!({"image": "c", "ports": ["1:1"], "volumes": ["/c:/c"]})
    );

    let dir = project(&[
        ("compose.yaml", "include:\n  - path: [a.yaml, b.yaml]\n"),
        ("a.yaml", "services: {x: {image: a}}"),
        ("b.yaml", "services: {x: {image: b}}"),
    ]);
    assert_eq!(load(&dir).services["x"]["image"], "b");

    for order in ["a.yaml, b.yaml", "b.yaml, a.yaml"] {
        let root = format!("include: [{order}]");
        let dir = project(&[
            ("compose.yaml", &root),
            (
                "a.yaml",
                "services: {x: {}}\nnetworks: {n: {internal: true}}",
            ),
            ("b.yaml", "services: {y: {}}\nnetworks: {n: }"),
        ]);
        assert_eq!(load(&dir).networks["n"]["internal"], true);
    }

    let dir = project(&[
        (
            "compose.yaml",
            "include: [a.yaml]\nnetworks: {n: {internal: false}}\nservices: {x: {image: , network_mode: }}",
        ),
        (
            "a.yaml",
            "services: {x: {image: a, network_mode: host}}\nnetworks: {n: {internal: true}}",
        ),
    ]);
    let loaded = load(&dir);
    assert_eq!(loaded.networks["n"]["internal"], false);
    assert_eq!(
        loaded.services["x"],
        json!({"image": "a", "network_mode": "host"})
    );
}

#[test]
fn what_cannot_be_read_stops_it_with_a_name_and_no_value() {
    for (text, words) in [
        ("include: [gone.yaml]", vec!["gone.yaml", "no such file"]),
        ("include: ['oci://x/y']", vec!["remote"]),
        ("include: ['https://x.test/y.git']", vec!["remote"]),
        ("include: [{}]", vec!["include"]),
        ("include: [a.yaml]", vec!["a.yaml", "extends"]),
    ] {
        let dir = project(&[
            ("compose.yaml", text),
            ("a.yaml", "services: {x: {extends: {service: y}}}"),
        ]);
        refused(&dir, &words);
    }
    let dir = project(&[
        ("compose.yaml", "include: [a.yaml]"),
        ("a.yaml", "services: {x: {password: hunter2}\n  : :"),
    ]);
    assert!(!refused(&dir, &["a.yaml: not valid YAML at line"]).contains("hunter2"));
    for given in ["5", "[{q: 1}]", "front"] {
        let text = format!("services: {{x: {{image: a, networks: {given}}}}}");
        refused(
            &project(&[("compose.yaml", &text)]),
            &["compose.yaml", "networks"],
        );
        let dir = project(&[
            ("compose.yaml", "services: {x: {image: a}}"),
            ("compose.override.yaml", &text),
        ]);
        assert!(compose::project(&dir, None).is_err(), "{given}");
    }
    for tag in ["!reset", "!override"] {
        let root = format!("include: [a.yaml]\nservices:\n  x:\n    ports: {tag} []\n");
        let dir = project(&[
            ("compose.yaml", &root),
            ("a.yaml", "services: {x: {image: a}}"),
        ]);
        let error = refused(&dir, &[tag, "docker compose config"]);
        assert!(!error.contains("not valid YAML"));
    }
}

#[test]
fn an_environment_file_is_not_read_and_utf_16_is() {
    let dir = project(&[("prod.env", "A=1")]);
    let error = compose::read(&dir.join("prod.env")).unwrap_err().0;
    assert_eq!(error, "prod.env: environment files are not read");
    let gone = compose::read(&dir.join("gone")).unwrap_err().0;
    assert_eq!(gone, "gone: cannot be read (FileNotFoundError)");
    let wide: Vec<u8> = std::iter::once(0xfeff)
        .chain("services: {x: {}}".encode_utf16())
        .flat_map(u16::to_le_bytes)
        .collect();
    std::fs::write(dir.join("compose.yaml"), wide).unwrap();
    assert_eq!(services(&dir), ["x"]);
}

#[test]
fn an_override_file_adds_and_an_empty_value_there_erases_nothing() {
    let dir = project(&[
        (
            "compose.yaml",
            "services: {x: {image: a, network_mode: host, ports: ['1:1']}}\nnetworks: {n: {internal: true}}",
        ),
        (
            "compose.override.yaml",
            "services: {x: {image: , network_mode: , ports: ['1:1']}}\nnetworks: {n: {internal: }}",
        ),
    ]);
    let (name, loaded) = compose::project(&dir, None).unwrap();
    let loaded = loaded.unwrap();
    assert_eq!(name, "compose.yaml");
    assert_eq!(
        loaded.services["x"],
        json!({"image": "a", "network_mode": "host", "ports": ["1:1", "1:1"], "volumes": [], "networks": []})
    );
    assert_eq!(loaded.networks["n"]["internal"], true);
    assert!(compose::project(&project(&[]), None).unwrap().1.is_none());
}
