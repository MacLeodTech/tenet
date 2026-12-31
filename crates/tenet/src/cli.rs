const USAGE: &str = "usage:
  tenet validate --arch <file> [--pattern <file>] [--url-map <file>] [--strict] [--format text|json]";

/// Runs one command and gives the exit code.
pub fn run(_args: &[String]) -> u8 {
    eprintln!("{USAGE}");
    2
}
