use crate::design;
use crate::validate::{self, documents, documents::Documents};
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};

const USAGE: &str = "usage:
  tenet validate --arch <file> [--pattern <file>] [--url-map <file>] [--strict] [--format text|json]";

/// Runs one command and gives the exit code.
pub fn run(args: &[String]) -> u8 {
    match args.first().map(String::as_str) {
        Some("validate") => validate_command(&args[1..]),
        Some("design") => design_command(&args[1..]),
        _ => usage(),
    }
}

fn usage() -> u8 {
    eprintln!("{USAGE}");
    2
}

/// One line of JSON for each design named. Exit 1 if any could not be read.
fn design_command(args: &[String]) -> u8 {
    let mut options = design::load::Options::default();
    let mut files = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--library" => match args.next() {
                Some(folder) => options.library.push(folder.into()),
                None => return usage(),
            },
            "--update-standards" => options.update = true,
            "--locked" => options.locked = true,
            "--offline" => options.offline = true,
            option if option.starts_with('-') => return usage(),
            file => files.push(PathBuf::from(file)),
        }
    }
    if files.is_empty() {
        return usage();
    }
    let mut out = std::io::stdout().lock();
    let mut code = 0;
    for file in files {
        let (report, read) = design::load::line(&file, &options);
        code = code.max(u8::from(!read));
        let _ = writeln!(out, "{report}");
    }
    code
}

#[derive(Default)]
struct Options {
    arch: Option<PathBuf>,
    pattern: Option<PathBuf>,
    url_map: Option<PathBuf>,
    strict: bool,
    json: bool,
}

fn options(args: &[String]) -> Option<Options> {
    let mut options = Options::default();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--arch" => options.arch = Some(args.next()?.into()),
            "--pattern" => options.pattern = Some(args.next()?.into()),
            "--url-map" => options.url_map = Some(args.next()?.into()),
            "--strict" => options.strict = true,
            "--format" => match args.next()?.as_str() {
                "json" => options.json = true,
                "text" => options.json = false,
                _ => return None,
            },
            _ => return None,
        }
    }
    options.arch.is_some().then_some(options)
}

fn read(path: &Path) -> Result<Value, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let value: Value = serde_json::from_str(&text)
        .map_err(|e| format!("{} is not valid JSON: {e}", path.display()))?;
    if !value.is_object() {
        return Err(format!("{}: expected a JSON object", path.display()));
    }
    Ok(value)
}

fn validate_command(args: &[String]) -> u8 {
    let Some(options) = options(args) else {
        return usage();
    };
    match report(&options) {
        Ok(report) => {
            // A reader that stops early, as `head` does, loses the rest and nothing else.
            let _ = write(&mut std::io::stdout().lock(), &report, options.json);
            u8::from(report.has_errors() || options.strict && report.has_warnings())
        }
        Err(message) => {
            eprintln!("{message}");
            1
        }
    }
}

fn write(out: &mut impl Write, report: &validate::Report, json: bool) -> std::io::Result<()> {
    if json {
        return writeln!(out, "{:#}", report.json());
    }
    for o in report.outputs() {
        let severity = if o.severity == validate::Severity::Error {
            "ERROR"
        } else {
            "WARNING"
        };
        writeln!(out, "{severity:<8} {}  {}  [{}]", o.path, o.message, o.code)?;
    }
    if report.outputs().next().is_none() {
        writeln!(out, "No problems found")?;
    }
    Ok(())
}

fn report(options: &Options) -> Result<validate::Report, String> {
    let arch_file = options.arch.as_deref().ok_or("no architecture")?;
    let arch = read(arch_file)?;
    let folder = |file: &Path| match file.parent() {
        Some(folder) if !folder.as_os_str().is_empty() => folder.to_path_buf(),
        _ => PathBuf::from("."),
    };
    let base = options
        .pattern
        .as_deref()
        .map_or_else(|| PathBuf::from("."), folder);
    // What the command line names brings its own project with it.
    let files = [Some(arch_file), options.pattern.as_deref()];
    let projects = files
        .into_iter()
        .flatten()
        .filter_map(documents::project_of);
    let docs = Documents::new(options.url_map.as_deref(), &base, projects.collect())?;
    let pattern = match &options.pattern {
        Some(file) => Some(read(file)?),
        None => validate::own_pattern(&arch, &folder(arch_file), &docs)?,
    };
    validate::validate(&arch, pattern.as_ref(), &docs)
}
