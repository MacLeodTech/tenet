use serde_json::json;
use tenet::design::{js, yaml, yaml::Step};

const TWICE: &str = "Source contains multiple documents; please use YAML.parseAllDocuments()";

fn data(text: &str) -> serde_json::Value {
    yaml::read(text).expect(text).data
}

fn refused(text: &str) -> (String, Option<usize>) {
    let error = yaml::read(text).err().expect(text);
    (error.message, error.line)
}

#[test]
fn values_are_typed_as_yaml_1_2() {
    assert_eq!(
        data(
            "a: yes\nb: 0o17\nc: 012\ne: 2026-01-01\nf: True\ng: ~\nh: 0x1A\ni: 1.50\nj: '1'\nk: !!str 2\n"
        ),
        json!({"a": "yes", "b": 15, "c": 12, "e": "2026-01-01", "f": true, "g": null,
               "h": 26, "i": 1.5, "j": "1", "k": "2"})
    );
    assert_eq!(data("<<: {b: 1}"), json!({"<<": {"b": 1}}));
}

#[test]
fn keys_are_text_and_numbers_come_first_as_in_javascript() {
    let data = data("b: 1\n'10': 2\n2: 3\n~: 4\nTRUE: 5\n");
    assert_eq!(
        js::stringify(&data),
        r#"{"2":3,"10":2,"b":1,"":4,"true":5}"#
    );
}

#[test]
fn numbers_are_written_as_javascript_writes_them() {
    let data = data("a: 9007199254740993\nb: 1e21\nc: 2.0\nd: -0\ne: 1.5e-7\n");
    assert_eq!(
        js::stringify(&data),
        r#"{"a":9007199254740992,"b":1e+21,"c":2,"d":0,"e":1.5e-7}"#
    );
}

#[test]
fn what_cannot_be_read_names_its_line() {
    assert_eq!(
        refused("a: 1\nb: 2\na: 3\n"),
        ("Map keys must be unique".into(), Some(3))
    );
    assert_eq!(refused(""), ("the file is empty".into(), None));
    assert_eq!(refused("# nothing\n"), ("the file is empty".into(), None));
    assert_eq!(
        refused("- a\n"),
        (
            "the file must be a map with a \"nodes\" key".into(),
            Some(1)
        )
    );
    assert_eq!(
        refused("a: 1\n---\nb: 2\n").0,
        "Source contains multiple documents; please use YAML.parseAllDocuments()"
    );
    assert_eq!(
        refused("a: 1\nb: *gone\n"),
        (
            "Unresolved alias (the anchor must be set before the alias): gone".into(),
            Some(2)
        )
    );
}

#[test]
fn broken_yaml_is_said_in_plain_words_at_the_mistake() {
    // The third line is indented too far.
    assert_eq!(
        refused("a:\n  name: x\n    runtime: y\n"),
        (
            "a \":\" is not expected here: check how this line is indented, or put the value in quotes"
                .into(),
            Some(3)
        )
    );
    assert_eq!(
        refused("a:\n  b: 1\n c: 2\n"),
        (
            "this line does not fit the lines above it: check how it is indented".into(),
            Some(3)
        )
    );
}

#[test]
fn what_tenet_refuses_today_is_still_refused() {
    let indicator = "Plain value cannot start with block scalar indicator >";
    assert_eq!(refused("a: {b: c, >d: e}\n"), (indicator.into(), Some(1)));
    assert_eq!(refused("...\ntitle: x\n").0, TWICE);
    assert_eq!(
        refused("a: 1\n: flows:\n  order: 2\n"),
        (
            "Nested mappings are not allowed in compact mappings".into(),
            Some(2)
        )
    );
    assert_eq!(refused("a: 1\n? [b]\n: 2\n").0, "a key must be plain text");
}

#[test]
fn hostile_files_are_refused_not_crashed_on() {
    let deep = format!("a: {}{}", "[".repeat(10_000), "]".repeat(10_000));
    assert!(yaml::read(&deep).is_err());
    let mut bomb = String::from("a: &a [x, x, x, x, x, x, x, x, x]\n");
    let mut last = 'a';
    for name in 'b'..='i' {
        let refs = vec![format!("*{last}"); 9].join(", ");
        bomb += &format!("{name}: &{name} [{refs}]\n");
        last = name;
    }
    assert_eq!(
        refused(&bomb).0,
        "Excessive alias count indicates a resource exhaustion attack"
    );
}

#[test]
fn lines_of_values_and_keys() {
    let doc = yaml::read("\u{feff}title: x\r\nnodes:\r\n  web:\r\n    type: a\r\n    contains:\r\n      - api\r\n  api: &n {type: b}\r\n  db: *n\r\n")
        .expect("read");
    use Step::{Index, Key};
    assert_eq!(doc.line(&[]), Some(1));
    assert_eq!(doc.line(&[Key("nodes"), Key("web")]), Some(4));
    assert_eq!(doc.key_line(&[Key("nodes"), Key("web")]), Some(3));
    assert_eq!(
        doc.line(&[Key("nodes"), Key("web"), Key("contains"), Index(0)]),
        Some(6)
    );
    assert_eq!(doc.line(&[Key("nodes"), Key("api")]), Some(7));
    // Inside an alias there is nothing written, so the alias itself is the place.
    assert_eq!(doc.line(&[Key("nodes"), Key("db"), Key("type")]), Some(8));
    // Something missing is placed at what holds it.
    assert_eq!(doc.line(&[Key("nodes"), Key("none")]), Some(3));
}

#[test]
fn infinite_numbers_and_maps_as_keys_are_refused() {
    for text in ["a: .inf\n", "a: -.Inf\n", "a: .nan\n"] {
        assert_eq!(
            refused(text),
            ("a number must be finite".into(), Some(1)),
            "{text}"
        );
    }
    assert_eq!(
        refused("a: &m {b: 1}\n*m : 2\n"),
        ("a key must be plain text".into(), Some(2))
    );
    let deep = format!("a: {}{}", "[".repeat(400), "]".repeat(400));
    assert_eq!(refused(&deep).0, "the file is nested too deeply");
}

#[test]
fn a_carriage_return_alone_is_refused() {
    // Today's reader does not end a line there: what is a comment to it must not become a waiver here.
    let text = "nodes:\n  a: {type: service}\n# old note\rwaivers:\n";
    let Err(error) = tenet::design::yaml::parse(text) else {
        panic!("a lone carriage return was read");
    };
    assert_eq!(error.line, Some(3));
    assert!(
        error.message.contains("carriage return"),
        "{}",
        error.message
    );
    assert!(tenet::design::yaml::parse("a: 1\r\nb: 2\r\n").is_ok());
}
