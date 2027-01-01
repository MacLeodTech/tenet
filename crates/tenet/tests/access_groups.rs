//! AWS security groups, with the cases of tests/test_access.py, which is whole here.
mod common;

#[test]
fn security_groups_and_the_rest_of_access() {
    common::replay("test_access", |_| true);
}

#[test]
fn many_instances_of_one_part_are_no_more_paths_than_the_part() {
    let group = "aws_security_group.g";
    let mut resources = vec![serde_json::json!({
        "address": group, "type": "aws_security_group", "mode": "managed",
        "values": {"id": "sg-1", "ingress": [{"self": true}]}})];
    resources.extend((0..1100).map(|i| {
        serde_json::json!({"address": format!("aws_instance.i[{i}]"), "type": "aws_instance",
                           "mode": "managed", "values": {"vpc_security_group_ids": ["sg-1"]}})
    }));
    let plan = serde_json::json!({
        "planned_values": {"root_module": {"resources": resources}},
        "configuration": {"root_module": {"resources": [
            {"address": group, "type": "aws_security_group", "expressions": {}},
            {"address": "aws_instance.i", "type": "aws_instance", "expressions": {}}]}}});
    let dir = common::scratch();
    let path = dir.join("show.json");
    std::fs::write(&path, plan.to_string()).unwrap();
    let arch = serde_json::json!({"relationships": [], "nodes": [
        {"unique-id": "web", "node-type": "service",
         "metadata": [{"runtime": {"terraform-address": "aws_instance.i"}}]}]});
    match tenet::drift::terraform(&arch, &path, None, None) {
        Ok(found) => assert!(found.iter().all(|f| !f.line.contains("given access"))),
        Err(tenet::drift::Failed::Input(error)) => panic!("{}", error.0),
        Err(tenet::drift::Failed::Design(why)) => panic!("{why}"),
    }
}
