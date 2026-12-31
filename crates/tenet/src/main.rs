mod cli;
mod validate;

use std::process::ExitCode;

fn main() -> ExitCode {
    let args = std::env::args_os().skip(1).map(|a| a.into_string());
    // An argument that is not text names no command and no option.
    let args: Vec<String> = args.collect::<Result<_, _>>().unwrap_or_default();
    ExitCode::from(cli::run(&args))
}
