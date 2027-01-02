//! The whole picture (`diagram.mjs`, and the cases of `diagram.test.mjs` without marks or bands, which come with
//! `compare`'s views). `data/picture.json` is what `diagram.mjs` draws for one small design.

use serde_json::{Value, json};
use tenet::draw::{Picture, control_lines, picture, with_banner};

fn node(id: &str, node_type: &str) -> Value {
    json!({"unique-id": id, "node-type": node_type, "name": id, "description": id})
}

fn control(id: &str) -> Value {
    json!({"x": {"description": "x", "requirements": [{"requirement-url": "u", "config": {"control-id": id}}]}})
}

fn with(mut value: Value, key: &str, held: Value) -> Value {
    value[key] = held;
    value
}

fn link(id: &str, a: &str, b: &str) -> Value {
    json!({"unique-id": id, "relationship-type": {"connects": {"source": {"node": a}, "destination": {"node": b}}}})
}

fn arch() -> Value {
    json!({
        "nodes": [with(node("sys", "system"), "controls", control("SEC-SECRET-01")),
            with(node("api", "service"), "controls", control("SEC-AUTHN-01")), node("db", "database")],
        "relationships": [
            {"unique-id": "c", "relationship-type": {"composed-of": {"container": "sys", "nodes": ["api", "db"]}}},
            with(link("r", "api", "db"), "controls", control("SEC-TLS-01"))]
    })
}

fn finding(element: Value, message: &str) -> Value {
    json!({"severity": "error", "source": "enforce", "element": element, "control": "SEC-AUTHN-01",
        "message": message, "file": null, "line": null})
}

const CHECKED: Picture = Picture {
    checked: true,
    passed: None,
    subtitle: None,
    failed: None,
    labels: None,
    counted: None,
    note: None,
    bands: None,
};

fn draw(arch: &Value, findings: &[Value]) -> String {
    let svg = picture(arch, findings, &CHECKED).unwrap();
    parses(&svg);
    svg
}

/// Every element closes in order, and no text or attribute holds a bare `<` or `&` or a control character.
fn parses(svg: &str) {
    assert!(
        !svg.chars()
            .any(|c| c.is_control() && !"\t\n\r".contains(c) && c < '\u{20}'),
        "a control character"
    );
    let mut open: Vec<&str> = Vec::new();
    let mut rest = svg;
    while let Some(start) = rest.find('<') {
        entities(&rest[..start]);
        let end = start + rest[start..].find('>').expect("an unfinished tag");
        let tag = &rest[start + 1..end];
        rest = &rest[end + 1..];
        if tag.starts_with('!') {
            continue;
        }
        assert!(!tag.contains('<'), "{tag}");
        entities(tag);
        if let Some(name) = tag.strip_prefix('/') {
            assert_eq!(open.pop(), Some(name));
        } else if !tag.ends_with('/') {
            open.push(tag.split_whitespace().next().unwrap());
        }
    }
    assert!(open.is_empty(), "{open:?}");
}

fn entities(text: &str) {
    for (at, _) in text.match_indices('&') {
        let after = &text[at + 1..];
        assert!(
            ["amp;", "lt;", "gt;", "quot;", "apos;"]
                .iter()
                .any(|e| after.starts_with(e)),
            "a bare &: {text}"
        );
    }
}

fn recorded() -> Value {
    serde_json::from_str(include_str!("data/picture.json")).unwrap()
}

#[test]
fn a_small_design_is_drawn_as_today() {
    let data = recorded();
    let findings = data["findings"].as_array().unwrap();
    let options = Picture {
        subtitle: Some("Overview"),
        ..CHECKED
    };
    let svg = picture(&data["arch"], findings, &options).unwrap();
    assert_eq!(svg, data["svg"].as_str().unwrap());
}

#[test]
fn banners_are_as_today() {
    let data = recorded();
    let message = format!("design.tenet.yaml:3: boom <1> {}", "z".repeat(130));
    assert_eq!(
        with_banner(data["svg"].as_str(), &[message]),
        data["banner"].as_str().unwrap()
    );
    assert_eq!(
        with_banner(None, &["boom".into()]),
        data["alone"].as_str().unwrap()
    );
    let small = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"100\" height=\"10\" viewBox=\"0 0 100 10\">\n</svg>\n";
    assert_eq!(
        with_banner(Some(small), &["x".repeat(90)]),
        data["small"].as_str().unwrap()
    );
    let twice = with_banner(data["banner"].as_str(), &["second".into()]);
    assert_eq!(twice.matches("class=\"tenet-banner\"").count(), 1);
    parses(&twice);
}

#[test]
fn labels_controls_and_marks_errors() {
    let svg = draw(&arch(), &[finding(json!("api"), "x <y>")]);
    assert!(svg.contains("SEC-AUTHN-01"));
    assert!(svg.contains(r#"class="tenet-fail" data-for="api""#));
    assert!(!svg.contains(r#"class="tenet-fail" data-for="db""#));
    assert!(svg.contains("x &lt;y&gt;"));
}

#[test]
fn containers_are_labelled_and_marked_too() {
    let svg = draw(&arch(), &[finding(json!("sys"), "bad")]);
    assert!(svg.contains(r#"class="tenet-fail" data-for="sys""#));
    assert!(svg.contains(">SEC-SECRET-01</text>"));
}

#[test]
fn relationship_controls_and_failures_are_listed_below() {
    let svg = draw(&arch(), &[finding(json!("r"), "no tls")]);
    assert!(svg.contains("SEC-TLS-01: api → db"));
    assert!(svg.contains("no tls"));
    assert!(!svg.contains("All design checks pass"));
    let plain = draw(&json!({"nodes": arch()["nodes"], "relationships": []}), &[]);
    assert!(plain.contains("All design checks pass"));
}

#[test]
fn a_finding_with_no_element_still_shows() {
    assert!(draw(&arch(), &[finding(Value::Null, "pattern broken")]).contains("pattern broken"));
}

#[test]
fn unchecked_says_so() {
    let svg = picture(
        &arch(),
        &[],
        &Picture {
            checked: false,
            ..CHECKED
        },
    )
    .unwrap();
    assert!(svg.contains("not checked"));
    assert!(!svg.contains("All design checks pass"));
}

#[test]
fn text_cannot_leave_its_element() {
    let mut design = arch();
    design["title"] = json!("</text><script>\u{1}&");
    let svg = draw(&design, &[finding(json!("api"), "</text><script>\u{1}")]);
    assert!(!svg.contains("<script"));
    assert!(svg.contains("&lt;/text&gt;&lt;script&gt;"));
}

#[test]
fn a_control_on_connections_is_one_line_naming_the_shorter_side() {
    let many = |total: usize, without: &[usize]| {
        let relationships: Vec<Value> = (0..total)
            .map(|i| {
                let r = link(&format!("r{i}"), &format!("a{i}"), &format!("b{i}"));
                if without.contains(&i) {
                    r
                } else {
                    with(r, "controls", control("SEC-TLS-01"))
                }
            })
            .collect();
        control_lines(&json!({"nodes": [], "relationships": relationships}))
    };
    assert_eq!(many(27, &[]), ["SEC-TLS-01: all 27 connections"]);
    assert_eq!(
        many(27, &[0, 1]),
        ["SEC-TLS-01: 25 of 27 connections, not a0 → b0, a1 → b1"]
    );
    let rest: Vec<usize> = (2..27).collect();
    assert_eq!(
        many(27, &rest),
        ["SEC-TLS-01: 2 of 27 connections: a0 → b0, a1 → b1"]
    );
    assert_eq!(many(3, &[1, 2]), ["SEC-TLS-01: a0 → b0"]);
    assert_eq!(many(1, &[]), ["SEC-TLS-01: a0 → b0"]);
    assert_eq!(control_lines(&arch()), ["SEC-TLS-01: api → db"]);
    let mut contained = arch()["relationships"][0].clone();
    contained["controls"] = control("SEC-NET-01");
    assert_eq!(
        control_lines(&json!({"relationships": [contained]})),
        ["c: SEC-NET-01"]
    );
}

#[test]
fn a_connection_with_the_same_ends_is_named_with_its_protocol() {
    let one = with(
        with(link("one", "a", "b"), "protocol", json!("HTTPS")),
        "controls",
        control("SEC-TLS-01"),
    );
    let two = with(link("two", "a", "b"), "protocol", json!("JDBC"));
    let three = with(link("three", "b", "c"), "controls", control("SEC-TLS-01"));
    let lines = control_lines(&json!({"relationships": [one, two, three]}));
    assert_eq!(lines, ["SEC-TLS-01: 2 of 3 connections, not a → b (JDBC)"]);
}

#[test]
fn a_title_and_subtitle_head_the_picture() {
    let mut design = arch();
    design["title"] = json!("Claims <&>");
    let svg = picture(
        &design,
        &[],
        &Picture {
            subtitle: Some("Overview"),
            ..CHECKED
        },
    )
    .unwrap();
    assert!(svg.contains(">Claims &lt;&amp;&gt;<"));
    assert!(svg.contains(">Overview<"));
    let bare = draw(&arch(), &[]);
    assert!(!bare.contains("tenet-title") && !bare.contains("tenet-subtitle"));
}

#[test]
fn the_key_has_only_what_the_picture_uses() {
    let key = |svg: String| {
        let key = svg
            .split("<g class=\"tenet-key\">")
            .nth(1)
            .unwrap()
            .split("<!--/key-->")
            .next()
            .unwrap()
            .to_string();
        key.split("</text>")
            .filter_map(|part| {
                part.rsplit_once('>')
                    .filter(|_| part.contains("<text"))
                    .map(|(_, word)| word.to_string())
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(key(draw(&arch(), &[])), ["Service", "Database"]);
    assert_eq!(
        key(draw(&arch(), &[finding(json!("api"), "x")])),
        ["Service", "Database", "Fails a check"]
    );
}

#[test]
fn lines_show_their_protocol_and_titles_are_drawn_over_them() {
    let mut design = arch();
    design["relationships"][1]["protocol"] = json!("HTTPS");
    let svg = draw(&design, &[]);
    assert!(svg.contains(">HTTPS</text>"));
    assert!(svg.find(">sys</text>").unwrap() > svg.rfind("<polyline").unwrap());
    assert!(svg.find("class=\"calm-container\"").unwrap() < svg.find("<polyline").unwrap());
}

#[test]
fn both_copies_of_a_failing_part_are_outlined() {
    let holds = |id, container| json!({"unique-id": id, "relationship-type": {"composed-of": {"container": container, "nodes": ["s"]}}});
    let design = json!({"nodes": [node("g", "system"), node("h", "system"), node("s", "service")],
        "relationships": [holds("c1", "g"), holds("c2", "h")]});
    let svg = draw(&design, &[finding(json!("s"), "x")]);
    assert_eq!(svg.matches(r#"class="tenet-fail" data-for="s""#).count(), 2);
}

#[test]
fn no_parts_still_a_picture() {
    let svg = draw(&json!({"nodes": [], "relationships": []}), &[]);
    assert!(svg.starts_with("<svg xmlns="));
    assert!(svg.contains("All design checks pass"));
    draw(&json!({"nodes": arch()["nodes"], "relationships": []}), &[]);
}

#[test]
fn same_design_same_bytes() {
    assert_eq!(draw(&arch(), &[]), draw(&arch(), &[]));
}
