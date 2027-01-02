//! Redraw on every save (`watch.mjs`).
//!
//! The file is looked at twice a second, which covers an editor that saves by renaming another file onto it.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::sleep;
use std::time::{Duration, Instant, SystemTime};

use serde_json::Value;

use crate::check::{self, Against};
use crate::design::load::{Failed, Options};
use crate::draw::with_banner;
use crate::{report, review, write};

const LOOK: Duration = Duration::from_millis(500);
/// A change is acted on once two looks this far apart agree.
const SETTLE: Duration = Duration::from_millis(100);

/// What one pass over the design came to.
pub enum Pass {
    Checked {
        findings: Vec<Value>,
        ran: bool,
        /// What this build does not write yet.
        not_yet: Vec<String>,
    },
    Failed(String),
}

type Stamp = Option<(SystemTime, u64)>;

fn stamp(file: &Path) -> Stamp {
    let found = std::fs::metadata(file).ok()?;
    Some((
        found.modified().unwrap_or(SystemTime::UNIX_EPOCH),
        found.len(),
    ))
}

/// Draws the views of a checked design. A failure marks those there are out of date, and is said with its name.
pub(crate) fn views(file: &Path, checked: &review::Checked) -> Result<usize, String> {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let said = |why: String| format!("{name}: views: {}", report::lines(&why));
    match review::write_views(file, checked) {
        // The views just drawn are this run's, whatever stands in another's place.
        Ok(views) => match views.left_alone {
            Some(why) => Err(said(why)),
            None => Ok(views.drawn),
        },
        Err(why) => {
            let why = said(why);
            review::stale_views(file, &why)?;
            Err(why)
        }
    }
}

fn pass(file: &Path, options: &Options, with_views: bool, on_done: &mut impl FnMut(Pass)) {
    let svg = write::beside(file, ".svg");
    let done = check::run(file, options, &Against::Design, &mut |arch, draft| {
        let text = format!("{}\n", crate::design::js::pretty(arch));
        write::named(&write::beside(file, ".architecture.json"), text.as_bytes())?;
        write::named(&svg, draft.as_bytes())
    })
    .and_then(|outcome| {
        write::named(&svg, outcome.svg.as_bytes())?;
        Ok(outcome)
    });
    match done {
        Ok(outcome) => {
            let viewed = match with_views {
                true => views(file, &outcome.checked()).map(|_| ()),
                false => Ok(()),
            };
            // A list of someone else's in the way must not spoil the picture that was just drawn.
            let listed = review::write_review(file, &outcome.checked());
            on_done(Pass::Checked {
                not_yet: outcome.not_yet,
                findings: outcome.findings,
                ran: outcome.ran,
            });
            if let Err(why) = listed.and(viewed) {
                on_done(Pass::Failed(report::lines(&why)));
            }
        }
        Err(failed) => {
            // An editor that saves by rename may leave a moment with no file; the next look brings it.
            if matches!(failed, Failed::Other(_)) && stamp(file).is_none() {
                return;
            }
            let (message, line) = failed.parts();
            let at = line.map_or_else(String::new, |line| format!(":{line}"));
            let name = file.file_name().unwrap_or_default().to_string_lossy();
            let message = format!("{name}{at}: {}", report::lines(&message));
            on_done(Pass::Failed(message.clone()));
            let banner = with_banner(write::last(&svg).as_deref(), std::slice::from_ref(&message));
            // The lists and pictures are marked even where the main picture cannot be.
            let drawn = write::named(&svg, banner.as_bytes());
            let viewed = match with_views {
                true => review::stale_views(file, &message),
                false => Ok(()),
            };
            let marked = drawn.and(viewed).and(review::stale(file, &message));
            if let Err(why) = marked {
                on_done(Pass::Failed(report::lines(&why)));
            }
        }
    }
}

/// Waits, and says whether it was told to stop meanwhile.
fn stopped(wait: Duration, stop: &AtomicBool) -> bool {
    let end = Instant::now() + wait;
    loop {
        if stop.load(Ordering::Relaxed) {
            return true;
        }
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        sleep(left.min(Duration::from_millis(50)));
    }
}

/// Draws the design now and again on each save, until `stop` is set.
pub fn watch(
    file: &Path,
    options: &Options,
    views: bool,
    mut on_done: impl FnMut(Pass),
    stop: &AtomicBool,
) {
    // Looked at before each pass, so that a save during one gets another.
    let mut seen = stamp(file);
    if seen.is_some() {
        pass(file, options, views, &mut on_done);
    }
    while !stopped(LOOK, stop) {
        let mut now = stamp(file);
        if now == seen {
            continue;
        }
        loop {
            if stopped(SETTLE, stop) {
                return;
            }
            let next = stamp(file);
            if next == now {
                break;
            }
            now = next;
        }
        seen = now;
        if seen.is_some() {
            pass(file, options, views, &mut on_done);
        }
    }
}
