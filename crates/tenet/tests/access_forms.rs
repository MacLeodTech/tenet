//! Grants written on the resource, inside another resource, or in other forms, with the cases of
//! tests/test_access_forms.py and test_access_forms_instances.py.
mod common;

/// Cases that also need what a policy's text allows; each module is replayed whole there.
const OTHERWISE: [&str; 7] = [
    "Shapes.test_a_policy_whose_statement_is_one_map",
    "InlineTexts.test_dynamic_blocks_leave_no_configuration",
    "InlineTexts.test_names_that_are_not_constants",
    "GoogleForms.test_a_project_iam_policy_reaches_by_role",
    "InTheRole.test_each_instance_keeps_its_own",
    "InTheRole.test_inline_policies",
    "InTheRole.test_managed_policy_arns",
];

#[test]
fn grants_in_other_forms() {
    common::replay("test_access_forms", |t| !OTHERWISE.contains(&t));
}

#[test]
fn grants_in_other_forms_with_instances() {
    common::replay("test_access_forms_instances", |t| !OTHERWISE.contains(&t));
}

#[test]
fn values_of_other_types() {
    common::replay("focus_terraform", |t| {
        t.starts_with("Shapes.") && !OTHERWISE.contains(&t)
    });
}

#[test]
fn no_line_holds_the_mark_of_a_made_up_block_or_a_value_of_a_policy() {
    for module in [
        "test_access_forms",
        "test_access_forms_instances",
        "focus_terraform",
    ] {
        common::replayed(module, |test, lines| {
            for line in lines {
                assert!(!line.contains('~'), "{test}: {line}");
                assert!(!line.contains("hunter2"), "{test}: {line}");
            }
        });
    }
}
