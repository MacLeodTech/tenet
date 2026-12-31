mod cli;
mod validate;

use std::process::ExitCode;

/// Schemas and links are followed by recursion, and Windows starts a program with far less
/// stack than Linux does, so the work is given its own.
const STACK: usize = 64 * 1024 * 1024;

fn main() -> ExitCode {
    let args = std::env::args_os().skip(1).map(|a| a.into_string());
    // An argument that is not text names no command and no option.
    let args: Vec<String> = args.collect::<Result<_, _>>().unwrap_or_default();
    let work = std::thread::Builder::new()
        .stack_size(STACK)
        .spawn(move || cli::run(&args));
    match work.map(std::thread::JoinHandle::join) {
        Ok(Ok(code)) => ExitCode::from(code),
        // The thread could not start, or panicked and said why.
        Ok(Err(_)) => ExitCode::from(101),
        Err(error) => {
            eprintln!("tenet could not start: {error}");
            ExitCode::FAILURE
        }
    }
}
