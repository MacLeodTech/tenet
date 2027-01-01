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

#[test]
fn a_configuration_of_another_shape_stops_where_python_stops() {
    // Python happens to get through these; here they are refused like the rest.
    const REFUSED_HERE: [&str; 6] = [
        "Configuration.test_references_that_are_text",
        "Configuration.test_a_block_that_is_a_number",
        "Configuration.test_a_provider_region_written_as_a_list",
        "Configuration.test_an_argument_that_is_a_list_of_text",
        "Configuration.test_an_argument_that_is_text",
        "Configuration.test_call_arguments_that_are_a_list",
    ];
    common::replay("focus_terraform", |t| {
        (t.starts_with("Configuration.") || t.starts_with("Referred."))
            && !REFUSED_HERE.contains(&t)
    });
    common::replayed("focus_terraform", |t, lines| {
        if REFUSED_HERE.contains(&t) {
            assert!(
                lines.len() == 1 && lines[0].contains(" of "),
                "{t}: {lines:?}"
            );
        }
    });
}
