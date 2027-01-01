//! The files tenet names itself, beside a design (`write.mjs`, and `outputsFor` of `pipeline.mjs`).

use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// `x.yaml` and `x.tenet.yaml` both give `x` and the suffix, beside the input.
pub fn beside(file: &Path, suffix: &str) -> PathBuf {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let lower = name.to_ascii_lowercase();
    let stem = [".tenet.yaml", ".tenet.yml", ".yaml", ".yml"]
        .iter()
        .find(|ending| lower.ends_with(*ending))
        .map_or(&name[..], |ending| &name[..name.len() - ending.len()]);
    file.with_file_name(format!("{stem}{suffix}"))
}

fn is_link(file: &Path) -> bool {
    std::fs::symlink_metadata(file).is_ok_and(|found| found.file_type().is_symlink())
}

/// Write a file. A link there is replaced, never followed: a repository can carry one that points anywhere.
pub fn own(file: &Path, data: &[u8]) -> io::Result<()> {
    if is_link(file) {
        // A link to a folder is removed as a folder on Windows.
        std::fs::remove_file(file).or_else(|_| std::fs::remove_dir(file))?;
    }
    // Opened first: a file that cannot be opened is left as it was.
    let mut out = std::fs::File::create(file)?;
    let written = out.write_all(data);
    // Whatever stopped it, half a picture is worse than none.
    if written.is_err() {
        drop(out);
        let _ = std::fs::remove_file(file);
    }
    written
}

fn full(kind: io::ErrorKind) -> bool {
    matches!(
        kind,
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded
    )
}

/// [`own`], with a message that names the file, and says what to do about a full disk.
pub fn named(file: &Path, data: &[u8]) -> Result<(), String> {
    own(file, data).map_err(|e| {
        let hint = if full(e.kind()) {
            "\nThe disk is full or over quota. Free space, or set TMPDIR to a folder elsewhere."
        } else {
            ""
        };
        format!("cannot write {}: {e}{hint}", file.display())
    })
}

/// The last picture written, for a banner to sit on.
pub fn last(file: &Path) -> Option<String> {
    if is_link(file) {
        return None;
    }
    std::fs::read(file)
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}
