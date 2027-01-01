//! Identity grants, with the cases of tests/test_access*.py.
mod common;

/// Cases that also need another part of the comparison; each module is replayed whole below or
/// where that part is tested.
const OTHERWISE: [&str; 12] = [
    "RolesPassedToModules.test_by_each_key",
    "NamedIdentity.test_a_role_on_the_whole_resource_group",
    "Identities.test_a_grant_keyed_by_something_else_is_named",
    "KeysOfModulesAndResources.test_a_module_index_is_not_a_resource_index",
    "NestedModules.test_a_role_made_in_a_module_inside_a_for_each_module",
    "RolesPassedToModules.test_by_a_local_map",
    "RolesPassedToModules.test_by_a_value_that_cannot_be_read",
    "Grants.test_managed_policy_and_document",
    "Review.test_inline_ingress_as_a_real_plan_writes_it",
    "Review.test_inline_ingress_that_cannot_be_read_is_listed",
    "Review.test_inline_self_rule",
    "Untraced.test_a_dynamic_statement",
];

fn of<'a>(classes: &'a [&str]) -> impl Fn(&str) -> bool + 'a {
    move |test| !OTHERWISE.contains(&test) && classes.contains(&test.split('.').next().unwrap())
}

#[test]
fn grants_review_and_notes() {
    common::replay("test_access", of(&["Grants", "Review", "Notes"]));
}

#[test]
fn an_identity_a_node_names_itself() {
    common::replay("test_access_named_identity", |t| !OTHERWISE.contains(&t));
}

#[test]
fn followed_through_the_configuration() {
    common::replay("test_access_wide", of(&["Traced"]));
    common::replay(
        "test_access_wide_modules",
        of(&[
            "NestedModules",
            "RolesPassedToModules",
            "NamedTargetOfAnUnpairedHolder",
            "KeysOfModulesAndResources",
            "Identities",
        ]),
    );
}

#[test]
fn instance_keys_and_values_that_cannot_be_traced() {
    common::replay("focus_terraform", of(&["Keys", "Untraced"]));
}
