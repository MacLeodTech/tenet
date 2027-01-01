//! A damaged plan is not checked: a part of it that is not what Terraform writes must never be read
//! as holding nothing. Today's tools stop on these.

use serde_json::{Value, json};
use tenet::terraform::Plan;

fn plan() -> Value {
    let resource =
        json!({"address": "a.b", "type": "a", "mode": "managed", "name": "b", "values": {}});
    let module = json!({"resources": [resource], "child_modules": [{"resources": []}]});
    let call = json!({"expressions": {}, "module": {"resources": []}});
    json!({
        "planned_values": {"root_module": module.clone()},
        "prior_state": {"values": {"root_module": module}},
        "configuration": {"root_module": {"resources": [{"address": "a.b", "expressions": {}}],
            "module_calls": {"m": call}}},
    })
}

fn loads(plan: &Value) -> bool {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("plan.json");
    std::fs::write(&file, plan.to_string()).unwrap();
    Plan::load(&file).unwrap().shape().is_ok()
}

fn with(at: &str, value: Value) -> Value {
    let mut plan = plan();
    match at.rsplit_once('/') {
        Some((parent, key)) => match plan.pointer_mut(parent).unwrap() {
            Value::Array(items) => items[key.parse::<usize>().unwrap()] = value,
            map => map[key] = value,
        },
        None => plan[at] = value,
    }
    plan
}

#[test]
fn a_whole_plan_loads_and_so_does_one_with_parts_left_out() {
    assert!(loads(&plan()));
    assert!(loads(&json!({})));
    assert!(loads(
        &json!({"values": {"root_module": {}}, "configuration": null, "prior_state": null})
    ));
}

#[test]
fn a_part_of_the_wrong_kind_is_refused() {
    let maps = [
        "/values",
        "/planned_values",
        "/configuration",
        "/prior_state",
        "/prior_state/values",
    ];
    let roots = [
        "/planned_values/root_module",
        "/prior_state/values/root_module",
        "/configuration/root_module",
        "/planned_values/root_module/child_modules/0",
        "/configuration/root_module/module_calls",
        "/configuration/root_module/module_calls/m",
        "/configuration/root_module/module_calls/m/module",
    ];
    let lists = [
        "/planned_values/root_module/resources",
        "/planned_values/root_module/child_modules",
        "/prior_state/values/root_module/resources",
        "/prior_state/values/root_module/child_modules",
        "/configuration/root_module/resources",
    ];
    let resources = [
        "/planned_values/root_module/resources/0",
        "/prior_state/values/root_module/resources/0",
        "/configuration/root_module/resources/0",
    ];
    let wrong = [json!(17), json!("x"), json!([1]), json!(true)];
    let mut passed = Vec::new();
    for (paths, also) in [
        (&maps[..], vec![]),
        (
            &roots[..],
            vec![json!(null), json!([]), json!(0), json!("")],
        ),
        (
            &lists[..],
            vec![json!(null), json!({}), json!(0), json!("")],
        ),
        (&resources[..], vec![json!(null)]),
    ] {
        for at in paths {
            for value in wrong.iter().chain(&also) {
                // A list is a list, whatever it holds.
                if paths == lists && value.is_array() {
                    continue;
                }
                if loads(&with(at, value.clone())) {
                    passed.push(format!("{at}: {value}"));
                }
            }
        }
    }
    for at in [
        "/planned_values/root_module/resources/0/address",
        "/planned_values/root_module/resources/0/type",
        "/configuration/root_module/resources/0/address",
        "/configuration/root_module/resources/0/expressions",
        "/planned_values/root_module/resources/0/values",
    ] {
        if loads(&with(at, json!(17))) {
            passed.push(format!("{at}: 17"));
        }
    }
    assert!(passed.is_empty(), "{passed:#?}");
}
