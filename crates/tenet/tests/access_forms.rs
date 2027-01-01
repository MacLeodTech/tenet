//! Grants written on the resource, inside another resource, or in other forms, with the cases of
//! tests/test_access_forms.py and test_access_forms_instances.py.
mod common;

#[test]
fn grants_in_other_forms() {
    common::replay("test_access_forms", |_| true);
}

#[test]
fn grants_in_other_forms_with_instances() {
    common::replay("test_access_forms_instances", |_| true);
}

#[test]
fn values_of_other_types() {
    common::replay("focus_terraform", |t| {
        t.starts_with("Shapes.") || t.starts_with("NullBlocks.")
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
