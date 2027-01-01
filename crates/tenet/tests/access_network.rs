//! Azure and Google Cloud network rules, with the cases of tests/test_netrules.py.
mod common;

#[test]
fn network_rules() {
    common::replay("test_netrules", |_| true);
}
