//! A part that says where its code is (`code`, `marker`, `handlers`, `routes`), with the cases of
//! tests/test_part_code.py, test_handler_files.py and test_routes.py.
mod common;

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tenet::enforce;

/// (violations, what was not verified, what was assumed), each as messages.
type Judged = (Vec<String>, Vec<String>, Vec<String>);

fn project(files: &[(&str, &str)]) -> PathBuf {
    let dir = common::scratch();
    for (name, text) in files {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    dir
}

fn judge_in(repo: &Path, settings: Value) -> Judged {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../controls/examples/sec-authn-01.control.json");
    let mut control: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    for (key, value) in settings.as_object().unwrap() {
        control["config"][key] = value.clone();
    }
    let arch = json!({"nodes": [{"unique-id": "api", "node-type": "service",
        "controls": {"authn": {"requirements": [control]}}}]});
    let options = enforce::Options {
        repo: repo.into(),
        ..Default::default()
    };
    let report = enforce::run(&arch, &options).unwrap();
    let message = |f: &enforce::findings::Finding| f.json["message"].as_str().unwrap().to_string();
    let open = |f: &&enforce::findings::Finding| f.json["unverified"] == true;
    (
        report.violations.iter().map(message).collect(),
        report.unverified.iter().filter(open).map(message).collect(),
        report
            .unverified
            .iter()
            .filter(|f| !open(f))
            .map(message)
            .collect(),
    )
}

fn judge(files: &[(&str, &str)], settings: Value) -> Judged {
    judge_in(&project(files), settings)
}

/// How many violations and how many not verified.
fn counts(judged: &Judged) -> (usize, usize) {
    (judged.0.len(), judged.1.len())
}

fn holds(messages: &[String], part: &str) -> bool {
    messages.iter().any(|m| m.contains(part))
}

const RUST: [(&str, &str); 1] = [(
    "crates/api/src/main.rs",
    "fn main() { router.layer(require_auth()) }",
)];

#[test]
fn the_folder_and_the_marker_a_part_names_are_looked_in() {
    assert_eq!(
        counts(&judge(
            &[("src/api/a.py", "@require_auth\ndef a(): pass")],
            json!({})
        )),
        (0, 0)
    );
    assert_eq!(
        counts(&judge(&[("src/api/a.py", "def a(): pass")], json!({}))),
        (1, 0)
    );
    assert_eq!(counts(&judge(&RUST, json!({}))), (0, 1));
    let ask = |code: Value, marker: &str| json!({"code": code, "marker": marker});
    let found = judge(&RUST, ask(json!("crates/api"), "require_auth("));
    assert_eq!(counts(&found), (0, 0));
    assert!(
        holds(&found.2, "require_auth(") && holds(&found.2, "crates/api"),
        "{:?}",
        found.2
    );
    for marker in ["verify_token(", "require.auth"] {
        assert_eq!(
            counts(&judge(&RUST, ask(json!("crates/api"), marker))).0,
            1,
            "{marker}"
        );
    }
    let two = [RUST[0], ("crates/admin/src/lib.rs", "fn open() {}")];
    let found = judge(
        &two,
        ask(json!(["crates/api", "crates/admin"]), "require_auth("),
    );
    assert_eq!(found.0.len(), 1);
    assert!(holds(&found.0, "crates/admin"));
    let aside = [
        ("crates/api/src/main.rs", "fn main() {}"),
        ("crates/api/tests/t.rs", "require_auth("),
        ("crates/api/README.md", "require_auth("),
        ("crates/api/target/x.rs", "require_auth("),
    ];
    assert_eq!(
        judge(&aside, ask(json!("crates/api"), "require_auth("))
            .0
            .len(),
        1
    );
    for code in ["nowhere", "docs"] {
        let found = judge(&[("docs/a.md", "x")], ask(json!(code), "require_auth("));
        assert_eq!(counts(&found), (0, 1), "{code}");
    }
}

#[test]
fn settings_that_cannot_be_used_are_violations() {
    for code in ["..", "/etc", "crates/../.."] {
        let found = judge(&RUST, json!({"code": code, "marker": "require_auth("}));
        assert!(
            found.0.len() == 1 && holds(&found.0, "inside the repository"),
            "{code}: {found:?}"
        );
    }
    for code in [
        "api/tests",
        ".hidden",
        "node_modules/x",
        "crates/api/target",
    ] {
        let file = format!("{code}/a.rs");
        let found = judge(
            &[(&file, "require_auth(")],
            json!({"code": code, "marker": "require_auth("}),
        );
        assert!(
            found.0.len() == 1 && holds(&found.0, "never counted"),
            "{code}: {found:?}"
        );
    }
    for settings in [
        json!({"code": 3}),
        json!({"marker": ""}),
        json!({"code": []}),
        json!({"code": "a\u{0}b"}),
        json!({"marker": "x\nall checks pass"}),
        json!({"marker": "a\u{1b}[2K"}),
        json!({"marker": "x", "handlers": "../*.rs"}),
        json!({"marker": "x", "handlers": "/etc/*"}),
        json!({"marker": "x", "handlers": 3}),
        json!({"marker": "x", "handlers": ["a", 1]}),
        json!({"marker": "x", "handlers": "*/".repeat(2000) + "x"}),
        json!({"marker": "x", "routes": 3}),
        json!({"marker": "x", "routes": []}),
    ] {
        assert_eq!(judge(&RUST, settings.clone()).0.len(), 1, "{settings}");
    }
}

const HANDLERS: [(&str, &str); 6] = [
    ("api/routes/orders.rs", "require_auth();"),
    ("api/routes/users.rs", "fn open() {}"),
    ("api/routes/health.rs", "require_auth();"),
    ("api/model.rs", "struct Order;"),
    ("api/routes/tests/t.rs", "fn t() {}"),
    ("api/routes/orders_test.rs", "fn t() {}"),
];

#[test]
fn each_handler_file_must_hold_the_marker() {
    let ask = json!({"code": "api", "marker": "require_auth(", "handlers": "routes/**/*.rs"});
    let found = judge(&HANDLERS, ask.clone());
    assert_eq!(found.0.len(), 1, "{found:?}");
    assert!(holds(&found.0, "api/routes/users.rs") && holds(&found.0, "must use require_auth("));
    assert!(!holds(&found.0, "@require_auth"));
    assert!(
        holds(&found.2, "each file of routes/**/*.rs in api"),
        "{:?}",
        found.2
    );
    assert_eq!(
        judge(
            &HANDLERS,
            json!({"marker": "require_auth(", "handlers": ["api/routes/*.rs"]})
        )
        .0
        .len(),
        1
    );
    let found = judge(
        &HANDLERS,
        json!({"code": "api", "marker": "x", "handlers": "handlers/*.rs"}),
    );
    assert_eq!(counts(&found), (0, 1));
    let ok = [("api/routes/a.rs", "require_auth(")];
    for name in [
        "build/x.rs",
        "test/x.rs",
        "vendor/x.rs",
        "test_connection.py",
        ".hidden/x.rs",
    ] {
        let other = format!("api/routes/{name}");
        let found = judge(
            &[ok[0], (&other, "fn x() {}")],
            json!({"code": "api", "marker": "require_auth(", "handlers": "routes/**/*"}),
        );
        assert!(
            found.0.is_empty() && holds(&found.1, name),
            "{name}: {found:?}"
        );
    }
    for name in ["x.spec.rs", "x_test.rs", "__tests__/x.rs"] {
        let other = format!("api/routes/{name}");
        let found = judge(&[ok[0], (&other, "fn x() {}")], ask.clone());
        assert_eq!(counts(&found), (0, 0), "{name}");
        assert!(holds(&found.2, name), "{name}: {found:?}");
    }
    let found = judge(
        &ok,
        json!({"code": "api", "marker": "require_auth(", "handlers": ["routes/*.rs", "admn/*.rs"]}),
    );
    assert!(holds(&found.1, "admn/*.rs"), "{found:?}");
    let found = judge(
        &[ok[0], ("api/routes/v1/b.rs", "fn b() {}")],
        json!({"code": "api", "marker": "require_auth(", "handlers": "./routes/**"}),
    );
    assert_eq!(found.0.len(), 1, "{found:?}");
    // Many `**` over a deep tree ends.
    let deep = "api/".to_string() + &"d/".repeat(40) + "a.rs";
    let found = judge(
        &[(&deep, "x")],
        json!({"code": "api", "marker": "x", "handlers": "**/".repeat(19) + "x"}),
    );
    assert_eq!(counts(&found), (0, 1));
}

#[cfg(unix)]
#[test]
fn a_link_out_of_the_repository_is_not_read() {
    use std::os::unix::fs::symlink;
    let outside = project(&[("secret.py", "require_auth(")]);
    for settings in [
        json!({"code": "api", "marker": "require_auth("}),
        json!({"marker": "require_auth("}),
    ] {
        let repo = project(&[("src/api/ok.py", ""), ("api/ok.py", "")]);
        symlink(outside.join("secret.py"), repo.join("api/x.py")).unwrap();
        symlink(outside.join("secret.py"), repo.join("src/api/x.py")).unwrap();
        let found = judge_in(&repo, settings);
        assert!(
            found.0.len() == 1 && holds(&found.1, "outside the repository"),
            "{found:?}"
        );
    }
    let repo = project(&[("api/routes/a.rs", "require_auth(")]);
    symlink(&outside, repo.join("api/routes/etc")).unwrap();
    let found = judge_in(
        &repo,
        json!({"code": "api", "marker": "require_auth(", "handlers": "routes/**/*"}),
    );
    assert!(!format!("{found:?}").contains("secret.py"), "{found:?}");
    assert!(
        holds(&found.1, "routes/etc is a linked folder"),
        "{found:?}"
    );
}

const GOOD: &str = "const {requireAuth} = require('auth');\napp.get('/a', requireAuth(), h);\n";
const OPEN: &str = "app.delete('/a', h);\n";

fn routes() -> Value {
    json!({"code": "api", "marker": "requireAuth(", "handlers": "routes/*.js", "routes": ["app.get(", "app.delete("]})
}

fn python() -> Value {
    json!({"code": "api", "marker": "@require_auth", "routes": ["@app.get(", "@app.post("]})
}

#[test]
fn each_route_must_hold_the_marker() {
    let both = format!("{GOOD}{OPEN}");
    let found = judge(&[("api/routes/a.js", &both)], routes());
    assert_eq!(found.0.len(), 1, "{found:?}");
    assert!(
        holds(
            &found.0,
            "no 'requireAuth(' for app.delete( in api/routes/a.js:3"
        ),
        "{found:?}"
    );
    assert!(holds(&found.2, "each route"));
    assert_eq!(
        counts(&judge(&[("api/routes/a.js", GOOD)], routes())),
        (0, 0)
    );
    let found = judge(
        &[
            ("api/routes/a.js", GOOD),
            ("api/routes/admin/purge.js", OPEN),
        ],
        routes(),
    );
    assert!(holds(&found.0, "api/routes/admin/purge.js:1"), "{found:?}");
    assert_eq!(
        counts(&judge(
            &[("api/routes/a.js", GOOD), ("api/db.js", "query();")],
            routes()
        )),
        (0, 0)
    );
    let found = judge(
        &[
            ("api/routes/a.js", GOOD),
            ("api/routes/b.js", "router.patch(h);"),
        ],
        routes(),
    );
    assert!(
        found.0.len() == 1 && holds(&found.0, "api/routes/b.js"),
        "{found:?}"
    );
    let one_line = "app.get('/a', requireAuth(), h); app.delete('/a', h);";
    assert_eq!(judge(&[("api/routes/a.js", one_line)], routes()).0.len(), 1);
    let found = judge(
        &[
            ("api/routes/a.js", GOOD),
            ("api/routes/a.test.js", OPEN),
            ("api/tests/b.js", OPEN),
        ],
        routes(),
    );
    assert_eq!(counts(&found), (0, 0), "{found:?}");
    let found = judge(
        &[("api/routes/a.js", GOOD), ("api/build/b.js", &both)],
        routes(),
    );
    assert!(
        found.0.is_empty() && holds(&found.1, "api/build/b.js"),
        "{found:?}"
    );
    let found = judge(&[("api/routes/a.js", "requireAuth(")], routes());
    assert!(
        found.0.is_empty() && holds(&found.1, "app.get("),
        "{found:?}"
    );
    let defaults = "@app.get('/a')\ndef a(): pass\n@require_auth\ndef helper(): pass\n@app.get('/b')\ndef b(): pass\n";
    assert_eq!(
        judge(
            &[("src/api/a.py", defaults)],
            json!({"routes": "@app.get("})
        )
        .0
        .len(),
        1
    );
}

#[test]
fn the_decorators_above_a_route_are_part_of_it() {
    for passes in [
        "@app.get('/a')\n@require_auth\ndef a(): pass\n@require_auth\n@app.post('/b')\ndef b(): pass\n",
        "@app.get('/a')\n@app.post('/a')\n@require_auth\ndef a(): pass\n",
        "@require_auth\n@app.get('/a')\n@app.post('/a')\ndef a(): pass\n",
        "@require_auth(scope=f(')'))  # (\n@app.get('/a')\ndef a(): pass\n",
    ] {
        assert_eq!(
            counts(&judge(&[("api/a.py", passes)], python())),
            (0, 0),
            "{passes}"
        );
    }
    let next = "@app.get('/a')\ndef a(): pass\n\n@require_auth\n@app.post('/b')\ndef b(): pass\n";
    let found = judge(&[("api/a.py", next)], python());
    assert!(
        found.0.len() == 1 && holds(&found.0, "api/a.py:1"),
        "{found:?}"
    );
    let nest = json!({"code": "api", "marker": "@UseGuards(", "routes": ["@Get(", "@Delete("]});
    for text in [
        "  @Get() @UseGuards(A) list() {}\n  @Delete() remove() {}\n",
        "  @Get() @UseGuards(A) list() {}\n  @Delete()\n  remove() {}\n",
        "  @Get()\n  @UseGuards(A) list() {}\n  @Delete() remove() {}\n",
        "  @UseGuards(A) helper() {}\n  @Delete() remove() {}\n  @Get() @UseGuards(A) list() {}\n",
    ] {
        let found = judge(&[("api/a.ts", text)], nest.clone());
        assert!(
            found.0.len() == 1 && holds(&found.0, "@Delete("),
            "{text}: {found:?}"
        );
    }
}
