//! What the review of the branch found.
mod common;
mod plans;

use plans::{design, judge, plan, refused, resource};
use serde_json::{Value, json};

fn on_design(check: Value) -> Value {
    let mut arch = design(vec![check]);
    arch["controls"] = arch["nodes"][0]
        .as_object_mut()
        .unwrap()
        .remove("controls")
        .unwrap();
    arch
}

#[test]
fn a_check_that_lists_no_resources_stops_the_run() {
    let open = plan(vec![resource("aws_lb.b", json!({"internal": false}))]);
    for check in ["tf-ports", "tf-exposure"] {
        assert!(
            refused(&on_design(json!({"check": check, "message": "m"})), &open),
            "{check}"
        );
    }
}

#[test]
fn marks_of_the_wrong_shape_are_not_read_as_known() {
    let arch = design(vec![
        json!({"check": "tf-settings", "message": "m", "resources": [
        {"resource-type": "db_x", "when": {"name": "n"}, "each": "parameter", "attribute": "value", "equals": "x"}]}),
    ]);
    let found = plan(vec![resource(
        "db_x.a",
        json!({"parameter": [{"name": "n", "value": "x"}]}),
    )]);
    for marks in [json!(true), json!({"parameter": [true]})] {
        let mut plan = found.clone();
        plan["resource_changes"] =
            json!([{"address": "db_x.a", "change": {"after_unknown": marks}}]);
        assert!(refused(&arch, &plan), "{marks}");
    }
}

#[test]
fn a_secret_marked_above_the_setting_is_not_printed() {
    let settings = |rule: Value| {
        design(vec![
            json!({"check": "tf-settings", "message": "m", "resources": [rule]}),
        ])
    };
    let secret = |values: Value, marks: Value| {
        let mut found = plan(vec![resource("db_x.a", values)]);
        found["planned_values"]["root_module"]["resources"][0]["sensitive_values"] = marks;
        found
    };
    let nested = judge(
        &settings(json!({"resource-type": "db_x", "attribute": "b.password", "equals": "x"})),
        &secret(json!({"b": [{"password": "hunter2"}]}), json!({"b": true})),
    );
    assert_eq!(nested.violations, ["m [db_x.a: b.password = (sensitive)]"]);
    let named = judge(
        &settings(
            json!({"resource-type": "db_x", "when": {"name": "n"}, "each": "p", "attribute": "value", "equals": "x"}),
        ),
        &secret(
            json!({"p": [{"name": "o"}, {"name": "n", "value": "hunter2"}]}),
            json!({"p": true}),
        ),
    );
    assert_eq!(named.violations, ["m [db_x.a: n = (sensitive)]"]);
    let whole = judge(
        &design(vec![
            json!({"check": "tf-attribute", "message": "m", "resource-type": "db_x",
        "attribute": "password", "equals": "x"}),
        ]),
        &secret(json!({"password": "hunter2"}), json!(true)),
    );
    assert_eq!(whole.violations, ["m [db_x.a: password = (sensitive)]"]);
}

#[test]
fn a_whole_number_is_not_rounded_to_meet_a_rule() {
    assert!(!tenet::py::equal(
        &json!(9007199254740993_i64),
        &json!(9007199254740992.0)
    ));
    assert!(!tenet::py::equal(
        &json!(9007199254740992.0),
        &json!(9007199254740993_i64)
    ));
    assert!(tenet::py::equal(&json!(5), &json!(5.0)));
    assert!(tenet::py::equal(&json!(true), &json!(1.0)));
}

/// Modules nested `levels` deep, each passing two variables written from two.
fn nested(levels: usize) -> Value {
    let both = json!({"references": ["var.v0", "var.v1"]});
    let mut module = json!({"resources": [{"address": "aws_lb_listener.l", "type": "aws_lb_listener",
        "expressions": {"load_balancer_arn": {"references": ["var.v0"]}}}]});
    for _ in 0..levels {
        module = json!({"module_calls": {"m": {"expressions": {"v0": both, "v1": both}, "module": module}}});
    }
    module
}

#[test]
fn nested_modules_end() {
    let arch = on_design(json!({"check": "tf-exposure", "message": "m",
        "resources": [{"resource-type": "azurerm_network_interface"}]}));
    let mut found = plan(vec![
        resource("azurerm_linux_virtual_machine.v", json!({})),
        resource("azurerm_network_interface.n", json!({})),
    ]);
    found["configuration"] = json!({"root_module": nested(40)});
    let started = std::time::Instant::now();
    // Either answered or stopped with a reason.
    refused(&arch, &found);
    assert!(started.elapsed().as_secs() < 180);
}

#[test]
fn a_long_reference_is_quick() {
    let written = vec!["a.".repeat(500_000) + "b", "c".into()];
    let started = std::time::Instant::now();
    assert_eq!(tenet::terraform::follow::most_specific(&written).len(), 2);
    assert!(started.elapsed().as_secs() < 10);
    let written = ["local.a", "local.a.b", "local.a[0]", "local.ab"].map(String::from);
    assert_eq!(
        tenet::terraform::follow::most_specific(&written),
        ["local.a.b", "local.a[0]", "local.ab"]
    );
}
