//! Read-only Git in a repository that is not trusted. Nothing its configuration names may run: no
//! file system monitor, and no fetch of a missing object.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

/// What Git printed, or nothing if it could not be run or did not succeed.
pub fn output(repo: &Path, args: &[&str], given: Option<Vec<u8>>) -> Option<Vec<u8>> {
    let mut command = Command::new("git");
    command.arg("-C").arg(repo);
    for setting in [
        "core.fsmonitor=false",
        "protocol.ext.allow=never",
        "core.sshCommand=false",
    ] {
        command.args(["-c", setting]);
    }
    for name in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
    ] {
        command.env_remove(name);
    }
    command
        .args(args)
        .env("GIT_NO_LAZY_FETCH", "1")
        .stdin(if given.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    // Written beside the reading, so neither side waits on a full pipe.
    let writing = child
        .stdin
        .take()
        .zip(given)
        .map(|(mut stdin, given)| std::thread::spawn(move || stdin.write_all(&given)));
    let done = child.wait_with_output().ok()?;
    if let Some(writing) = writing {
        let _ = writing.join();
    }
    done.status.success().then_some(done.stdout)
}
