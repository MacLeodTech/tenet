//! The lists and pictures written beside a design, apart from its picture (`writeReview` of `grid-draw.mjs`).

mod context;
mod context_draw;
pub mod crossings;
mod flow_steps;
mod grid;
mod grid_draw;
mod journeys;
mod owned;
mod route;
mod views;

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
    let written = [
        crossings::write(file, checked),
        grid_draw::write(file, checked),
        context_draw::write(file, checked),
        journeys::write(file, checked),
    ];
    written.into_iter().collect()
}

/// Says on what an earlier run left that it is out of date: a run that failed must not leave it read as its own.
pub fn stale(file: &Path, message: &str) -> Result<(), String> {
    // Every kind is tried: one that cannot be marked does not leave the others looking current.
    let marked = [
        crossings::stale(file, message),
        grid_draw::stale(file, message),
        context_draw::stale(file, message),
        journeys::stale(file, message),
    ];
    marked.into_iter().collect()
}

/// What drawing the views came to.
pub struct Views {
    pub drawn: usize,
    /// A file of somebody else's where a view goes. It was left as it is, and the others were drawn.
    pub left_alone: Option<String>,
}

/// Draws the views of a design's groups. After an error, none of them may be read as this run's.
pub fn write_views(file: &Path, checked: &Checked) -> Result<Views, String> {
    views::write(file, checked)
}

/// Says on the views an earlier run left that they are out of date.
pub fn stale_views(file: &Path, message: &str) -> Result<(), String> {
    views::stale(file, message)
}
