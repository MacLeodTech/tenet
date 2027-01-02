//! A design held against a repository (`check`) or one deployment file (`compare`).

use std::path::{Path, PathBuf};

use serde_json::Value;
use tenet::check::{self, Against, Deployed, Deployment, Outcome, Repo};
use tenet::design::load::{Failed, Options};

// Put together here, so this file does not itself hold what the check looks for.
fn secret_line() -> String {
    format!(
        "const SAMPLE: &str = \"-----BEGIN {} KEY-----\";",
        "PRIVATE"
    )
}

struct Project(tempfile::TempDir);

impl Project {
    fn new(files: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files {
            let file = dir.path().join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        Project(dir)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.path().join(name)
    }

    fn run(&self, against: &Against) -> Result<Outcome, Failed> {
        check::run(
            &self.path("design.tenet.yaml"),
            &Options::default(),
            against,
            &mut |_, _| Ok(()),
        )
    }

    fn repo(&self) -> Repo {
        Repo {
            repo: self.0.path().into(),
            compose: None,
            tfshow: None,
            kubernetes: None,
        }
    }

    fn against(&self, file: Deployed, environment: Option<&str>) -> Result<Outcome, Failed> {
        self.run(&Against::Deployment(Deployment {
            file,
            environment: environment.map(str::to_string),
        }))
    }

    fn compose(&self, environment: Option<&str>) -> Result<Outcome, Failed> {
        self.against(Deployed::Compose(self.path("compose.yaml")), environment)
    }
}

fn message(finding: &Value) -> &str {
    finding["message"].as_str().unwrap()
}

fn from<'a>(outcome: &'a Outcome, source: &str) -> Vec<&'a Value> {
    let all = outcome.findings.iter();
    all.filter(|f| f["source"] == source).collect()
}

const DATABASE: &str = "title: t\nnodes:\n  db: {type: database, controls: [SEC-DATA-01]}\n";
const PUBLIC: &str = "services:\n  db:\n    image: postgres\n    ports: [\"5432:5432\"]\n";

const REQUIRED: &str =
    "library: LIBRARY\nsets:\n  all:\n    - {control: SEC-LOG-01, on: {node-type: service}}\n";
const PIPELINE: &str = "    - {pipeline: tests, before: production, level: warn}\n";

fn standards(extra: &str) -> String {
    let library = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../controls");
    let library = library.canonicalize().unwrap();
    let library = library.to_str().unwrap().trim_start_matches(r"\\?\");
    REQUIRED.replace("LIBRARY", &format!("'{library}'")) + extra
}

#[test]
fn a_repository_adds_what_enforce_finds() {
    let project = Project::new(&[("design.tenet.yaml", DATABASE), ("compose.yaml", PUBLIC)]);
    let outcome = project.run(&Against::Repo(project.repo())).unwrap();
    assert!(outcome.ran);
    let found = from(&outcome, "enforce");
    assert!(
        found
            .iter()
            .any(|f| f["severity"] == "error" && f["file"] == "compose.yaml"),
        "{found:?}"
    );
    let design = project.run(&Against::Design).unwrap();
    assert!(from(&design, "enforce").iter().all(|f| f["file"].is_null()));
}

#[test]
fn accepted_then_waived() {
    let line = secret_line();
    let plain = "title: t\ncontrols: [SEC-SECRET-01]\nnodes:\n  api: {type: service}\n";
    let waiver = "waivers:\n  - {control: SEC-SECRET-01, scope: design, reason: r, approved-by: s, expires: \"2999-01-01\"}\n";
    let accepted = format!(
        "accepted:\n  - file: src/rules.rs\n    control: SEC-SECRET-01\n    quote: '{line}'\n    reason: r\n    approved-by: s\n    expires: \"2999-01-01\"\n"
    );
    let source = format!("{line}\n");
    let errors = |design: &str| {
        let project = Project::new(&[("design.tenet.yaml", design), ("src/rules.rs", &source)]);
        project.run(&Against::Repo(project.repo())).unwrap()
    };
    let before = errors(plain);
    let on_the_line = |o: &Outcome| {
        let all = o.findings.iter();
        all.filter(|f| f["file"] == "src/rules.rs")
            .cloned()
            .collect::<Vec<_>>()
    };
    assert_eq!(on_the_line(&before)[0]["severity"], "error");
    assert!(on_the_line(&before)[0]["element"].is_null());

    let after = errors(&format!("{plain}{accepted}{waiver}"));
    assert_eq!(on_the_line(&after)[0]["severity"], "info");
    assert!(
        message(&on_the_line(&after)[0]).contains("(accepted by s until 2999-01-01: r)"),
        "{:?}",
        after.findings
    );
    assert!(
        after
            .findings
            .iter()
            .any(|f| message(f).ends_with("covers no error")),
        "{:?}",
        after.findings
    );
}

#[test]
fn pipeline_rules_are_not_yet_run() {
    let design = "title: t\nstandards: {source: ./standards, sets: [all]}\nnodes:\n  api: {type: service, controls: [SEC-LOG-01]}\nwaivers:\n  - {control: PIPE-tests, scope: design, reason: r, approved-by: s, expires: \"2999-01-01\"}\n";
    let rules = standards(PIPELINE);
    let project = Project::new(&[
        ("design.tenet.yaml", design),
        ("standards/standards.yaml", &rules),
    ]);
    let line = "tenet: this build does not yet run the pipeline rules of the standards";
    let outcome = project.run(&Against::Repo(project.repo())).unwrap();
    assert_eq!(outcome.not_yet, [line]);
    assert!(
        outcome
            .findings
            .iter()
            .all(|f| f["control"] != "PIPE-tests")
    );
    // The picture outlives the exit code: it must not say that all pass.
    assert!(!outcome.svg.contains("class=\"tenet-pass\""));
    // Without a repository there is no pipeline to read.
    assert!(project.run(&Against::Design).unwrap().not_yet.is_empty());

    let rules = standards("");
    let project = Project::new(&[
        ("design.tenet.yaml", design),
        ("standards/standards.yaml", &rules),
    ]);
    let outcome = project.run(&Against::Repo(project.repo())).unwrap();
    assert!(outcome.not_yet.is_empty());
}

#[test]
fn a_deployment_adds_drift_then_its_checks() {
    let compose = format!("{PUBLIC}  extra:\n    image: nginx\n");
    let project = Project::new(&[("design.tenet.yaml", DATABASE), ("compose.yaml", &compose)]);
    let outcome = project.compose(None).unwrap();
    assert!(outcome.ran);
    let sources: Vec<&str> = outcome
        .findings
        .iter()
        .filter_map(|f| f["source"].as_str())
        .filter(|s| *s == "drift" || *s == "enforce")
        .collect();
    let drifted = sources.iter().position(|s| *s == "drift").unwrap();
    let checked = sources.iter().rposition(|s| *s == "enforce").unwrap();
    assert!(drifted < checked, "{:?}", outcome.findings);
    assert!(outcome.svg.contains("Compared with what is deployed"));
}

const ZONED: &str = "title: t
standards: {source: ./standards, sets: [all]}
environments:
  test: {name: Test}
  prod: {name: Production, production: true}
zones:
  app: {name: Application}
nodes:
  api-test: {type: service, environment: test, zone: app}
  api-prod: {type: service, environment: prod, zone: app, controls: [SEC-LOG-01]}
";

#[test]
fn one_environment_is_compared() {
    let rules = standards("");
    let project = Project::new(&[
        ("design.tenet.yaml", ZONED),
        ("standards/standards.yaml", &rules),
        ("compose.yaml", "services:\n  api-prod:\n    image: nginx\n"),
    ]);
    let whole = project.compose(None).unwrap();
    let missing = |o: &Outcome| {
        let found = from(o, "drift");
        found.iter().any(|f| message(f).contains("api-test"))
    };
    assert!(missing(&whole), "{:?}", whole.findings);
    let one = project.compose(Some("prod")).unwrap();
    assert!(!missing(&one), "{:?}", one.findings);
    // The design is still checked whole.
    assert!(
        from(&one, "standards")
            .iter()
            .any(|f| f["element"] == "api-test" && f["severity"] == "error"),
        "{:?}",
        one.findings
    );
    // Nothing of a comparison is left unwritten, zones or not.
    assert!(one.not_yet.is_empty());
    let checked = project.run(&Against::Design).unwrap();
    assert!(checked.not_yet.is_empty(), "{:?}", checked.not_yet);
}

#[test]
fn what_cannot_be_compared_is_an_error() {
    let project = Project::new(&[
        ("design.tenet.yaml", DATABASE),
        ("compose.yaml", "services: {}\n"),
        ("plan.json", "{"),
        ("k8s/notes.txt", "nothing here\n"),
    ]);
    let Err(failed) = project.compose(None) else {
        panic!("an empty Compose file was compared");
    };
    let said = failed.parts().0;
    assert!(said.ends_with("not a Compose file with services"), "{said}");
    let plan = Deployed::Terraform {
        plan: project.path("plan.json"),
        tf_dir: None,
    };
    assert!(project.against(plan, None).is_err());
    let manifests = Deployed::Kubernetes(project.path("k8s"));
    assert!(project.against(manifests, None).is_err());
}

#[test]
fn an_unreadable_plan_is_not_a_pass() {
    let project = Project::new(&[("design.tenet.yaml", DATABASE), ("plan.json", "{")]);
    let mut repo = project.repo();
    repo.tfshow = Some(project.path("plan.json"));
    let outcome = project.run(&Against::Repo(repo)).unwrap();
    assert!(
        from(&outcome, "enforce").iter().any(
            |f| f["severity"] == "error" && message(f).contains("plan.json: not the output of")
        ),
        "{:?}",
        outcome.findings
    );
    assert!(!outcome.svg.contains("class=\"tenet-pass\""));
}

#[test]
fn a_change_the_plan_does_not_spell_out_stops_the_check() {
    // Today's tool stops on each of these; what is not known until apply must not be read as nothing.
    for change in [r#""change": "Http","#, r#""change": null,"#, ""] {
        let resource = r#"{"address": "azurerm_postgresql_flexible_server.db", "mode": "managed", "type": "azurerm_postgresql_flexible_server", "name": "db", "values": {}}"#;
        let plan = format!(
            r#"{{"planned_values": {{"root_module": {{"resources": [{resource}]}}}}, "resource_changes": [{{{change} "address": "azurerm_postgresql_flexible_server.db"}}]}}"#
        );
        let project = Project::new(&[("design.tenet.yaml", DATABASE), ("plan.json", &plan)]);
        let mut repo = project.repo();
        repo.tfshow = Some(project.path("plan.json"));
        let outcome = project.run(&Against::Repo(repo)).unwrap();
        assert!(!outcome.ran, "{change}: {:?}", outcome.findings);
        assert!(
            from(&outcome, "enforce")
                .iter()
                .any(|f| message(f).ends_with("a resource change of the plan is not a map")),
            "{change}: {:?}",
            outcome.findings
        );
    }
}

#[test]
fn a_reference_that_is_no_name_stops_the_check() {
    let example =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/azure-claims-platform");
    let plan: Value =
        serde_json::from_str(&std::fs::read_to_string(example.join("plan.json")).unwrap()).unwrap();
    // On a resource, and on what a module call is given: today's tool stops on either.
    let call = serde_json::json!({"m": {"expressions": {"x": {"references": [5]}}, "module": {}}});
    let path = "/configuration/root_module/resources/10/expressions/resource_group_name/references";
    for (at, wrong) in [
        (path, serde_json::json!([5])),
        (path, serde_json::json!(5)),
        ("/configuration/root_module/module_calls", call),
    ] {
        let mut plan = plan.clone();
        match plan.pointer_mut(at) {
            Some(found) => *found = wrong.clone(),
            None => plan["configuration"]["root_module"]["module_calls"] = wrong.clone(),
        }
        let project = Project::new(&[("plan.json", &plan.to_string())]);
        let against = Against::Repo(Repo {
            repo: example.clone(),
            compose: None,
            tfshow: Some(project.path("plan.json")),
            kubernetes: None,
        });
        let design = example.join("design.tenet.yaml");
        let outcome = check::run(&design, &Options::default(), &against, &mut |_, _| Ok(()))
            .unwrap_or_else(|e| panic!("{}", e.parts().0));
        assert!(!outcome.ran, "{at}: {wrong}");
        assert!(
            from(&outcome, "enforce")
                .iter()
                .any(|f| message(f).ends_with("\"references\" of the plan are not a list of names")),
            "{at}: {:?}",
            from(&outcome, "enforce")
        );
    }
}
