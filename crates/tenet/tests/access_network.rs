//! Azure and Google Cloud network rules, with the cases of tests/test_netrules.py.
mod common;

#[test]
fn network_rules() {
    common::replay("test_netrules", |_| true);
}

#[test]
fn values_of_other_types_as_python_takes_them() {
    common::replay("focus_terraform", |t| t.starts_with("Network."));
}
