//! AWS security groups, with the cases of tests/test_access.py, which is whole here.
mod common;

#[test]
fn security_groups_and_the_rest_of_access() {
    common::replay("test_access", |_| true);
}
