//! The lists and pictures written beside a design, apart from its picture (`writeReview` of `grid-draw.mjs`).

pub mod crossings;
mod owned;

use std::path::Path;

use serde_json::Value;

/// A checked design, as these are made from.
pub struct Checked<'a> {
    pub arch: &'a Value,
    pub findings: &'a [Value],
    /// Whether every check ran.
    pub ran: bool,
    pub repo_checks: bool,
    /// Node or connection id to the block that brought it in.
    pub blocks: &'a [(String, String)],
}

/// Writes what the design asks for, and removes what it no longer does. One that cannot be written does not hold
/// the others back.
pub fn write_review(file: &Path, checked: &Checked) -> Result<(), String> {
    crossings::write(file, checked)
}

/// Says on what an earlier run left that it is out of date: a run that failed must not leave it read as its own.
pub fn stale(file: &Path, message: &str) -> Result<(), String> {
    crossings::stale(file, message)
}
