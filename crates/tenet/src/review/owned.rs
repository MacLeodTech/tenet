//! Which of the files beside a design tenet wrote itself. Each carries a marker, so that somebody else's file of
//! the same name is never written over or removed.

use std::path::Path;

use crate::write;

/// The name of a design's picture without `.svg`: what every file beside it starts with.
pub(super) fn stem(file: &Path) -> String {
    let picture = write::beside(file, ".svg");
    let name = picture.file_name().unwrap_or_default().to_string_lossy();
    name.strip_suffix(".svg").unwrap_or(&name).to_string()
}

/// Whether a list may be written over: one that is not there, a link, or one that starts with our marker.
pub(super) fn ours(path: &Path, marker: &str) -> bool {
    match std::fs::symlink_metadata(path) {
        Err(_) => true,
        Ok(found) if found.file_type().is_symlink() => true,
        Ok(_) => std::fs::read(path).is_ok_and(|bytes| bytes.starts_with(marker.as_bytes())),
    }
}

/// A list of ours that is there, and no link.
pub(super) fn there(path: &Path, marker: &str) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|found| !found.file_type().is_symlink())
        && ours(path, marker)
}

pub(super) fn left_alone(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    format!("{name} was not written by tenet, so it was left alone; rename it")
}

pub(super) fn remove(path: &Path) -> Result<(), String> {
    std::fs::remove_file(path).map_err(|e| format!("cannot remove {}: {e}", path.display()))
}
