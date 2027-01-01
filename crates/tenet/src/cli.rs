use crate::add_control;
use crate::args::Args;
use crate::commands;
use crate::design;
use crate::drift;
use crate::enforce;
use crate::paths;
use crate::py;
use crate::validate::{self, documents, documents::Documents};
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};

pub(crate) const USAGE: &str = "usage:
  tenet render <file.yaml> [--library <dir>]... [--update-standards] [--locked] [--offline] [--format text|json|markdown]
  tenet watch <file.yaml>   the same as render, again on each save (Ctrl+C to stop)
  tenet check <file.yaml> [--repo <dir>] [--compose <file>] [--tfshow <plan.json>] [--kubernetes <path>] [--strict]
  tenet compare <file.yaml> (--compose <file> | --tfshow <plan.json> [--tf-dir <dir>] | --kubernetes <path>) [--repo <dir>] [--environment <name>] [--strict]
  tenet validate --arch <file> [--pattern <file>] [--url-map <file>] [--strict] [--format text|json]
  tenet enforce --arch <file> --repo <dir> [--compose <file>] [--tfshow <plan.json>] [--tf-dir <dir>] [--kubernetes <path>] [--only compose|terraform|kubernetes] [--strict] [--json]
  tenet enforce --arch <file> --model-only [--strict] [--json]
  tenet drift --arch <file> (--compose <file> | --terraform <show.json> [--tf-types <a,b>] [--tf-dir <dir>] | --kubernetes <path>) [--json]
  tenet paths --arch <file> --from <id> --to <id> [--must-pass-type <type>]... [--must-pass-id <id>]...
  tenet add-control --arch <file> --element <id> --control <id> [--domain <name>] [--examples <dir>]";

/// Runs one command and gives the exit code.
pub fn run(args: &[String]) -> u8 {
    match args.first().map(String::as_str) {
        Some("render") => commands::render(&args[1..]),
        Some("watch") => commands::watch(&args[1..]),
        Some("check") => commands::check(&args[1..]),
        Some("compare") => commands::compare(&args[1..]),
        Some("validate") => validate_command(&args[1..]),
        Some("design") => design_command(&args[1..]),
        Some("enforce") => enforce_command(&args[1..]),
        Some("drift") => drift_command(&args[1..]),
        Some("paths") => paths_command(&args[1..]),
        Some("add-control") => add_control_command(&args[1..]),
        Some(first) if first.starts_with('-') => options_first(args),
        _ => usage(),
    }
}

/// The design commands take their options before the command too, as today's tool does.
fn options_first(args: &[String]) -> u8 {
    let mut value = false;
    let mut command = None;
    for (at, arg) in args.iter().enumerate() {
        if arg == "--" {
            command = Some(at + 1).filter(|at| *at < args.len());
            break;
        }
        if value {
            value = false;
        } else if arg.starts_with('-') {
            value = commands::takes_value(arg);
        } else {
            command = Some(at);
            break;
        }
    }
    let Some(at) = command else { return usage() };
    let mut rest = args.to_vec();
    match rest.remove(at).as_str() {
        "render" => commands::render(&rest),
        "watch" => commands::watch(&rest),
        "check" => commands::check(&rest),
        "compare" => commands::compare(&rest),
        _ => usage(),
    }
}

pub(crate) fn usage() -> u8 {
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
    let value =
        py::json(&text).map_err(|e| format!("{} is not valid JSON: {e}", path.display()))?;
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

/// A call that cannot be run at all.
pub(crate) fn refused(why: &str) -> u8 {
    eprintln!("tenet: {why}");
    2
}

fn enforce_command(args: &[String]) -> u8 {
    let valued = [
        "--arch",
        "--repo",
        "--compose",
        "--tfshow",
        "--tf-dir",
        "--kubernetes",
        "--only",
    ];
    let args = match Args::parse(args, &valued, &["--json", "--model-only", "--strict"]) {
        Ok(args) => args,
        Err(why) => return refused(&why),
    };
    let Some(arch) = args.get("--arch") else {
        return refused("--arch is required");
    };
    let only = match args.get("--only").map(|o| (o, enforce::Input::parse(o))) {
        Some((other, None)) => return refused(&format!("--only cannot be {other}")),
        found => found.and_then(|(_, only)| only),
    };
    let repo = args.get("--repo").filter(|r| !r.is_empty());
    let model_only = args.has("--model-only");
    if repo.is_none() && !model_only {
        return refused("--repo is required unless --model-only is given");
    }
    if let Some(repo) = repo.filter(|r| !Path::new(r).is_dir()) {
        return refused(&format!("--repo is not a directory: {repo}"));
    }
    let options = enforce::Options {
        repo: repo.unwrap_or(".").into(),
        compose: args.get("--compose").map(str::to_string),
        model_only,
        only,
        tfshow: args
            .get("--tfshow")
            .filter(|p| !p.is_empty())
            .map(Into::into),
        tf_dir: args.get("--tf-dir").map(Into::into),
        kubernetes: args
            .get("--kubernetes")
            .filter(|p| !p.is_empty())
            .map(Into::into),
    };
    let report = read(Path::new(arch)).and_then(|arch| enforce::run(&arch, &options));
    let report = match report {
        Ok(report) => report,
        Err(why) => {
            eprintln!("tenet: {why}");
            return 1;
        }
    };
    let _ = print_report(&mut std::io::stdout().lock(), &report, args.has("--json"));
    let failed = args.has("--strict") && report.unverified.iter().any(is_unverified);
    u8::from(!report.violations.is_empty() || failed)
}

fn is_unverified(finding: &enforce::findings::Finding) -> bool {
    finding.json["unverified"] == true
}

fn print_report(out: &mut impl Write, report: &enforce::Report, json: bool) -> std::io::Result<()> {
    let all = report.violations.iter().chain(&report.unverified);
    if json {
        let all = Value::Array(all.map(|f| f.json.clone()).collect());
        return writeln!(out, "{}", py::dumps(&all, None));
    }
    if report.violations.is_empty() {
        let open = report
            .unverified
            .iter()
            .filter(|f| is_unverified(f))
            .count();
        if open > 0 {
            writeln!(out, "No violations; {open} not verified")?;
        } else {
            writeln!(out, "All {} enforcement checks pass", report.ran)?;
        }
    }
    for finding in all {
        writeln!(out, "{}", py::shown(&finding.text))?;
    }
    Ok(())
}

fn drift_command(args: &[String]) -> u8 {
    let valued = [
        "--arch",
        "--compose",
        "--terraform",
        "--kubernetes",
        "--tf-types",
        "--tf-dir",
    ];
    let args = match Args::parse(args, &valued, &["--json"]) {
        Ok(args) => args,
        Err(why) => return refused(&why),
    };
    let given: Vec<(&str, &str)> = ["--compose", "--terraform", "--kubernetes"]
        .into_iter()
        .filter_map(|name| Some((name, args.get(name)?)))
        .collect();
    if given.len() > 1 {
        return refused("only one of --compose, --terraform and --kubernetes can be given");
    }
    let (Some(arch), [(flag, given)]) = (args.get("--arch"), given.as_slice()) else {
        return refused("--arch and --compose, --terraform or --kubernetes are required");
    };
    let arch = match read(Path::new(arch)) {
        Ok(arch) => arch,
        Err(why) => {
            eprintln!("tenet: {why}");
            return 1;
        }
    };
    let given = Path::new(given);
    let found = match *flag {
        "--compose" => drift::compose(&arch, given),
        "--kubernetes" => drift::kubernetes(&arch, given),
        _ => {
            let types: Option<Vec<String>> = args
                .get("--tf-types")
                .filter(|t| !t.is_empty())
                .map(|t| t.split(',').map(str::to_string).collect());
            let folder = args.get("--tf-dir").map(Path::new);
            drift::terraform(&arch, given, types.as_deref(), folder)
        }
    };
    let found = match found {
        Ok(found) => found,
        Err(drift::Failed::Input(error)) => {
            eprintln!("{}", py::shown(&error.0));
            return 2;
        }
        Err(drift::Failed::Design(why)) => {
            eprintln!("tenet: {why}");
            return 1;
        }
    };
    let drifted = found.iter().any(|f| f.json["severity"] != "info");
    let json = args.has("--json");
    let failed = if json {
        found.iter().any(|f| f.json["severity"] == "error")
    } else {
        drifted
    };
    let mut out = std::io::stdout().lock();
    if json {
        let all = Value::Array(found.into_iter().map(|f| f.json).collect());
        let _ = writeln!(out, "{}", py::dumps(&all, None));
    } else {
        if !drifted {
            let _ = writeln!(out, "No drift: deployment matches the architecture");
        }
        for finding in found {
            let _ = writeln!(out, "{}", py::shown(&finding.line));
        }
    }
    u8::from(failed)
}

fn paths_command(args: &[String]) -> u8 {
    let valued = [
        "--arch",
        "--from",
        "--to",
        "--must-pass-type",
        "--must-pass-id",
    ];
    let args = match Args::parse(args, &valued, &[]) {
        Ok(args) => args,
        Err(why) => return refused(&why),
    };
    let (Some(arch), Some(from), Some(to)) =
        (args.get("--arch"), args.get("--from"), args.get("--to"))
    else {
        return refused("--arch, --from and --to are required");
    };
    let asked = paths::Asked {
        from,
        to,
        types: args.all("--must-pass-type"),
        ids: args.all("--must-pass-id"),
    };
    let found = read(Path::new(arch))
        .map_err(paths::Failed::Design)
        .and_then(|design| paths::find(&design, &asked));
    let found = match found {
        Ok(found) => found,
        Err(paths::Failed::NoPart(part)) => return refused(&format!("no part '{part}' in {arch}")),
        Err(paths::Failed::Design(why)) => {
            eprintln!("tenet: {why}");
            return 1;
        }
    };
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{} path(s) from {from} to {to}", found.total);
    for path in &found.missing {
        let _ = writeln!(
            out,
            "VIOLATION path skips required hop: {}",
            path.join(" -> ")
        );
    }
    u8::from(!found.missing.is_empty())
}

fn add_control_command(args: &[String]) -> u8 {
    let valued = ["--arch", "--element", "--control", "--domain", "--examples"];
    let args = match Args::parse(args, &valued, &[]) {
        Ok(args) => args,
        Err(why) => return refused(&why),
    };
    let (Some(arch), Some(element), Some(control)) = (
        args.get("--arch"),
        args.get("--element"),
        args.get("--control"),
    ) else {
        return refused("--arch, --element and --control are required");
    };
    let asked = add_control::Asked {
        arch,
        element,
        control,
        domain: args.get("--domain").filter(|d| !d.is_empty()),
        examples: args.get("--examples").map(Path::new),
    };
    match add_control::add(&asked) {
        Ok(said) => {
            let _ = writeln!(std::io::stdout(), "{said}");
            0
        }
        Err(why) => {
            eprintln!("{why}");
            1
        }
    }
}
