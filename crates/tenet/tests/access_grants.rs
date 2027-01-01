//! Identity grants, with the cases of tests/test_access*.py.
mod common;

#[test]
fn an_identity_a_node_names_itself() {
    common::replay("test_access_named_identity", |_| true);
}

#[test]
fn instance_keys_and_values_that_cannot_be_traced() {
    common::replay("focus_terraform", |t| {
        t.starts_with("Keys.") || t.starts_with("Untraced.")
    });
}
