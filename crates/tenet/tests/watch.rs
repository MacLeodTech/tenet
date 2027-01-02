//! `tenet watch` (`watch.mjs`, and `watch.test.mjs`).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use tenet::design::load::Options;
use tenet::watch::{Pass, watch};

mod common;

fn design(name: &str) -> String {
    format!("nodes: {{a: {{type: service, name: {name}}}}}\n")
}

fn until(what: &str, mut ready: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !ready() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(50));
    }
}

struct Session {
    folder: PathBuf,
    file: PathBuf,
    passes: Arc<Mutex<Vec<String>>>,
    stop: Arc<AtomicBool>,
    watcher: Option<JoinHandle<()>>,
}

impl Session {
    /// Watches a design that holds `text`, or does not exist yet.
    fn start(text: Option<String>) -> Session {
        let folder = common::scratch();
        let file = folder.join("d.tenet.yaml");
        if let Some(text) = text {
            std::fs::write(&file, text).unwrap();
        }
        let passes = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let watcher = {
            let (file, passes, stop) = (file.clone(), passes.clone(), stop.clone());
            thread::spawn(move || {
                let said = |pass| {
                    let said = match pass {
                        Pass::Checked { findings, ran, .. } => {
                            format!("checked {ran} {}", findings.len())
                        }
                        Pass::Failed(message) => message,
                    };
                    passes.lock().unwrap().push(said);
                };
                watch(&file, &Options::default(), false, said, &stop);
            })
        };
        Session {
            folder,
            file,
            passes,
            stop,
            watcher: Some(watcher),
        }
    }

    fn svg(&self) -> String {
        std::fs::read_to_string(self.folder.join("d.svg")).unwrap_or_default()
    }

    fn passes(&self) -> usize {
        self.passes.lock().unwrap().len()
    }

    /// Waits for the finished picture of a design with a part of this name.
    fn shows(&self, name: &str) {
        until(name, || {
            let svg = self.svg();
            self.passes() > 0
                && svg.contains(&format!(">{name}<"))
                && svg.contains("All design checks pass")
                && !svg.contains("tenet-banner")
        });
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(watcher) = self.watcher.take() {
            let _ = watcher.join();
        }
    }
}

#[test]
fn a_save_redraws() {
    let session = Session::start(Some(design("First")));
    session.shows("First");
    std::fs::write(&session.file, design("Second")).unwrap();
    session.shows("Second");
}

#[test]
fn a_broken_or_empty_file_keeps_the_last_picture_under_a_banner() {
    let session = Session::start(Some(design("First")));
    session.shows("First");
    for (text, message) in [("nodes: [", "d.tenet.yaml:"), ("", "the file is empty")] {
        std::fs::write(&session.file, text).unwrap();
        until(message, || {
            session.svg().contains(message) && session.svg().contains("tenet-banner")
        });
        assert!(session.svg().contains(">First<"));
        assert!(
            !session.svg().contains("All design checks pass"),
            "a broken file must not look passing"
        );
    }
    std::fs::write(&session.file, design("Third")).unwrap();
    session.shows("Third");
}

#[test]
fn save_by_rename_redraws() {
    let session = Session::start(Some(design("First")));
    session.shows("First");
    for name in ["Renamed", "Again"] {
        let beside = session.folder.join("tmp");
        std::fs::write(&beside, design(name)).unwrap();
        std::fs::rename(&beside, &session.file).unwrap();
        session.shows(name);
    }
}

#[test]
fn two_quick_saves_end_on_the_second() {
    let session = Session::start(Some(design("First")));
    session.shows("First");
    std::fs::write(&session.file, design("Early")).unwrap();
    thread::sleep(Duration::from_millis(550));
    std::fs::write(&session.file, design("Late")).unwrap();
    session.shows("Late");
    thread::sleep(Duration::from_millis(1500));
    session.shows("Late");
}

#[test]
fn a_missing_file_is_waited_for_and_an_unchanged_one_left_alone() {
    let session = Session::start(None);
    thread::sleep(Duration::from_millis(700));
    assert_eq!(session.passes(), 0);
    std::fs::write(&session.file, design("Here")).unwrap();
    session.shows("Here");
    let seen = session.passes();
    thread::sleep(Duration::from_millis(1500));
    assert_eq!(session.passes(), seen);
}
