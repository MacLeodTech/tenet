//! A Python regular expression, written by a user, run by `fancy-regex`. The pattern is read as
//! Python 3.14 reads it and written out again with every character spelled so that it cannot mean
//! anything else there. What is not known is an error: nothing is passed through.

use fancy_regex::{Regex, RegexBuilder};

/// What `\w` is in Python: letters, numbers and the underline.
const WORD: &str = r"[\p{L}\p{N}_]";
const NOT_WORD: &str = r"[^\p{L}\p{N}_]";
/// `str.isspace`: the four separator controls are space to Python only.
const SPACE: &str = r"[\s\x{1c}-\x{1f}]";
const NOT_SPACE: &str = r"[^\s\x{1c}-\x{1f}]";
/// Python takes these for one letter when case is ignored; Unicode's simple folding does not.
const DOTTED_I: [char; 4] = ['i', 'I', '\u{130}', '\u{131}'];
const DEEPEST: usize = 100;

pub struct Pattern {
    written: String,
    regex: Regex,
}

/// How far a search may go back on itself before it gives up: enough for any pattern that ends,
/// with more for a longer text, as scanning alone counts towards it.
const BACKTRACKS: usize = 10_000_000;
const BACKTRACKS_PER_BYTE: usize = 200;

fn built(written: &str, backtracks: usize) -> Result<Regex, String> {
    RegexBuilder::new(written)
        .backtrack_limit(backtracks)
        .build()
        .map_err(|e| e.to_string())
}

impl Pattern {
    pub fn new(pattern: &str) -> Result<Pattern, String> {
        let written = translate(pattern)?;
        let regex = built(&written, BACKTRACKS)?;
        Ok(Pattern { written, regex })
    }

    /// `re.search`. A search that gives up is an error, never "no match".
    pub fn search(&self, text: &str) -> Result<bool, String> {
        self.run(text, |regex| regex.is_match(text))
    }

    /// Where each match starts, and what it is.
    pub fn finditer<'t>(&self, text: &'t str) -> Result<Vec<(usize, &'t str)>, String> {
        self.run(text, |regex| {
            regex
                .find_iter(text)
                .map(|m| m.map(|m| (m.start(), m.as_str())))
                .collect()
        })
    }

    /// A search, tried again with more room if the text is long.
    fn run<T>(
        &self,
        text: &str,
        search: impl Fn(&Regex) -> fancy_regex::Result<T>,
    ) -> Result<T, String> {
        search(&self.regex).or_else(|why| {
            // A short text had all the room a longer try would give it.
            if text.len() < BACKTRACKS / BACKTRACKS_PER_BYTE / 10 {
                return Err(why.to_string());
            }
            let more = BACKTRACKS.saturating_add(text.len().saturating_mul(BACKTRACKS_PER_BYTE));
            search(&built(&self.written, more)?).map_err(|_| why.to_string())
        })
    }
}

/// `re.escape`, as far as `Pattern::new` needs it.
pub fn escape(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        if c.is_ascii() && !c.is_ascii_alphanumeric() && c != '_' {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[derive(Clone, Copy, Default)]
struct Flags {
    ignore: bool,
    multiline: bool,
    dotall: bool,
    verbose: bool,
}

/// What was written, how many characters it takes when that is always the same, and whether it
/// may be repeated.
struct Part {
    out: String,
    width: Option<u64>,
    repeats: bool,
}

fn part(out: impl Into<String>, width: u64) -> Part {
    Part {
        out: out.into(),
        width: Some(width),
        repeats: true,
    }
}

fn place(out: impl Into<String>) -> Part {
    Part {
        repeats: false,
        ..part(out, 0)
    }
}

enum Escape {
    Char(char),
    /// `\d`, `\s`, `\w` and their opposites: the class, the same inside brackets or out.
    Class(&'static str),
}

struct Reader {
    chars: Vec<char>,
    at: usize,
    flags: Flags,
    /// For each group, in the order they open: whether it has closed.
    groups: Vec<bool>,
    names: Vec<(String, usize)>,
    depth: usize,
}

fn refused<T>(why: &str) -> Result<T, String> {
    Err(why.to_string())
}

fn literal(c: char) -> String {
    if c.is_ascii_alphanumeric() {
        c.to_string()
    } else {
        format!(r"\x{{{:x}}}", u32::from(c))
    }
}

fn class_escape(c: char) -> Option<&'static str> {
    Some(match c {
        'd' => r"\d",
        'D' => r"\D",
        's' => SPACE,
        'S' => NOT_SPACE,
        'w' => WORD,
        'W' => NOT_WORD,
        _ => return None,
    })
}

fn translate(pattern: &str) -> Result<String, String> {
    let mut reader = Reader {
        chars: pattern.chars().collect(),
        at: 0,
        flags: Flags::default(),
        groups: Vec::new(),
        names: Vec::new(),
        depth: 0,
    };
    reader.global_flags()?;
    let body = reader.alternation()?;
    if reader.at < reader.chars.len() {
        return refused("unbalanced parenthesis");
    }
    let flag = if reader.flags.ignore { "(?i)" } else { "" };
    Ok(format!("{flag}{}", body.out))
}

impl Reader {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.at).copied()
    }

    fn next(&mut self) -> Option<char> {
        let c = self.peek();
        self.at += usize::from(c.is_some());
        c
    }

    fn eat(&mut self, c: char) -> bool {
        let found = self.peek() == Some(c);
        self.at += usize::from(found);
        found
    }

    fn starts(&self, text: &str) -> bool {
        let mut rest = self.chars[self.at..].iter();
        text.chars().all(|c| rest.next() == Some(&c))
    }

    /// Comments, and in verbose mode the space between things.
    fn skip(&mut self) -> Result<(), String> {
        loop {
            if self.starts("(?#") {
                while self.next() != Some(')') {
                    if self.peek().is_none() {
                        return refused("missing ), unterminated comment");
                    }
                }
            } else if self.flags.verbose
                && self.peek().is_some_and(|c| " \t\n\r\x0b\x0c".contains(c))
            {
                self.at += 1;
            } else if self.flags.verbose && self.peek() == Some('#') {
                while self.next().is_some_and(|c| c != '\n') {}
            } else {
                return Ok(());
            }
        }
    }

    /// `(?ims)` for the whole pattern, which Python allows only at its start.
    fn global_flags(&mut self) -> Result<(), String> {
        loop {
            self.skip()?;
            let start = self.at;
            if !self.starts("(?") {
                return Ok(());
            }
            self.at += 2;
            let mut flags = self.flags;
            while let Some(c) = self.peek().filter(|c| "imsxu".contains(*c)) {
                set(&mut flags, c, true);
                self.at += 1;
            }
            if self.at == start + 2 || !self.eat(')') {
                self.at = start;
                return Ok(());
            }
            self.flags = flags;
        }
    }

    fn alternation(&mut self) -> Result<Part, String> {
        let mut all = self.sequence()?;
        while self.eat('|') {
            let other = self.sequence()?;
            all.out.push('|');
            all.out.push_str(&other.out);
            if all.width != other.width {
                all.width = None;
            }
        }
        Ok(all)
    }

    fn sequence(&mut self) -> Result<Part, String> {
        let mut out = String::new();
        let mut width = Some(0u64);
        loop {
            self.skip()?;
            if matches!(self.peek(), None | Some('|' | ')')) {
                return Ok(Part {
                    out,
                    width,
                    repeats: true,
                });
            }
            let mut atom = self.atom()?;
            self.skip()?;
            if let Some((quantifier, fixed)) = self.quantifier()? {
                if !atom.repeats {
                    return refused("nothing to repeat");
                }
                atom.width = atom.width.zip(fixed).and_then(|(w, n)| w.checked_mul(n));
                let lazy = self.eat('?');
                atom.out = if !lazy && self.eat('+') {
                    // As Python does it, which is more than one atomic group round the whole:
                    // each pass gives nothing back, and neither does the repeat.
                    format!("(?>(?:(?>{})){quantifier})", atom.out)
                } else {
                    let lazy = if lazy { "?" } else { "" };
                    format!("(?:{}){quantifier}{lazy}", atom.out)
                };
                self.skip()?;
                if self.quantifier()?.is_some() {
                    return refused("multiple repeat");
                }
            }
            out.push_str(&atom.out);
            width = width.zip(atom.width).and_then(|(a, b)| a.checked_add(b));
        }
    }

    /// `*`, `+`, `?` or `{m,n}`, and the count when it is exactly one number. A `{` that is not
    /// of that form is itself.
    fn quantifier(&mut self) -> Result<Option<(String, Option<u64>)>, String> {
        if let Some(c) = self.peek().filter(|c| "*+?".contains(*c)) {
            self.at += 1;
            return Ok(Some((c.to_string(), None)));
        }
        let start = self.at;
        if !self.eat('{') || self.peek() == Some('}') {
            self.at = start;
            return Ok(None);
        }
        let low = self.digits();
        let comma = self.eat(',');
        let high = if comma { self.digits() } else { low.clone() };
        if !self.eat('}') {
            self.at = start;
            return Ok(None);
        }
        let count = |text: &str| match text {
            "" => Ok(None),
            digits => digits
                .parse::<u32>()
                .map(Some)
                .map_err(|_| "the repetition number is too large".to_string()),
        };
        let (low, high) = (count(&low)?, count(&high)?);
        let least = low.unwrap_or(0);
        if high.is_some_and(|high| high < least) {
            return refused("min repeat greater than max repeat");
        }
        let most = high.map(|n| n.to_string()).unwrap_or_default();
        let fixed = (high == Some(least)).then(|| u64::from(least));
        let written = if fixed.is_some() {
            format!("{{{least}}}")
        } else {
            format!("{{{least},{most}}}")
        };
        Ok(Some((written, fixed)))
    }

    fn digits(&mut self) -> String {
        let mut out = String::new();
        while let Some(c) = self.peek().filter(char::is_ascii_digit) {
            out.push(c);
            self.at += 1;
        }
        out
    }

    fn atom(&mut self) -> Result<Part, String> {
        let flags = self.flags;
        Ok(match self.next() {
            Some('.') if flags.dotall => part("(?s:.)", 1),
            Some('.') => part(r"[^\x{a}]", 1),
            Some('^') if flags.multiline => place("(?m:^)"),
            Some('^') => place("^"),
            // Python's `$` is the end, or just before a last newline.
            Some('$') if flags.multiline => place(r"(?=\x{a}|\z)"),
            Some('$') => place(r"(?=\x{a}?\z)"),
            Some('[') => self.class()?,
            Some('(') => self.group()?,
            Some('\\') => self.escaped()?,
            Some('*' | '+' | '?') => return refused("nothing to repeat"),
            Some('{') => {
                self.at -= 1;
                if self.quantifier()?.is_some() {
                    return refused("nothing to repeat");
                }
                self.at += 1;
                part(literal('{'), 1)
            }
            Some(c) => part(self.character(c), 1),
            None => return refused("unexpected end of pattern"),
        })
    }

    fn character(&self, c: char) -> String {
        if self.flags.ignore && DOTTED_I.contains(&c) {
            format!("[{}]", DOTTED_I.map(literal).concat())
        } else {
            literal(c)
        }
    }

    fn escaped(&mut self) -> Result<Part, String> {
        // A boundary is between what Python calls a word and what it does not.
        match self.peek() {
            Some('A') => {
                self.at += 1;
                return Ok(place("^"));
            }
            Some('Z' | 'z') => {
                self.at += 1;
                return Ok(place(r"\z"));
            }
            Some('b') => {
                self.at += 1;
                return Ok(place(format!(
                    "(?-i:(?<={WORD})(?!{WORD})|(?<!{WORD})(?={WORD}))"
                )));
            }
            Some('B') => {
                self.at += 1;
                return Ok(place(format!(
                    "(?-i:(?<={WORD})(?={WORD})|(?<!{WORD})(?!{WORD}))"
                )));
            }
            Some('1'..='9') if !self.octal_ahead() => return self.numbered(),
            _ => {}
        }
        Ok(match self.escape(false)? {
            Escape::Char(c) => part(self.character(c), 1),
            Escape::Class(class) => part(format!("(?-i:{class})"), 1),
        })
    }

    /// Three octal digits are a character; fewer are the number of a group.
    fn octal_ahead(&self) -> bool {
        let three = self.chars.get(self.at..self.at + 3);
        three.is_some_and(|c| c.iter().all(|c| ('0'..='7').contains(c)))
    }

    fn numbered(&mut self) -> Result<Part, String> {
        let mut number = 0;
        for _ in 0..2 {
            if let Some(d) = self.peek().and_then(|c| c.to_digit(10)) {
                number = number * 10 + d as usize;
                self.at += 1;
            }
        }
        self.reference(number)
    }

    fn reference(&mut self, number: usize) -> Result<Part, String> {
        match number.checked_sub(1).and_then(|i| self.groups.get(i)) {
            Some(true) => Ok(Part {
                out: format!(r"(?:\{number})"),
                width: None,
                repeats: true,
            }),
            Some(false) => refused("cannot refer to an open group"),
            None => refused("invalid group reference"),
        }
    }

    /// What follows a backslash, outside brackets (where the places are read before this) or in.
    fn escape(&mut self, in_class: bool) -> Result<Escape, String> {
        let Some(c) = self.next() else {
            return refused("bad escape (end of pattern)");
        };
        if let Some(class) = class_escape(c) {
            return Ok(Escape::Class(class));
        }
        let code = match c {
            'a' => 7,
            'b' if in_class => 8,
            'f' => 12,
            'n' => 10,
            'r' => 13,
            't' => 9,
            'v' => 11,
            'x' => self.hex(2)?,
            'u' => self.hex(4)?,
            'U' => self.hex(8)?,
            '0'..='7' => {
                let mut code = c.to_digit(8).unwrap_or(0);
                for _ in 0..2 {
                    if let Some(d) = self.peek().and_then(|c| c.to_digit(8)) {
                        code = code * 8 + d;
                        self.at += 1;
                    }
                }
                if code > 0o377 {
                    return refused("octal escape value outside of range");
                }
                code
            }
            c if c.is_ascii_alphanumeric() => return Err(format!("bad escape \\{c}")),
            c => u32::from(c),
        };
        char::from_u32(code)
            .map(Escape::Char)
            .ok_or_else(|| "a character that does not exist".to_string())
    }

    fn hex(&mut self, count: usize) -> Result<u32, String> {
        let mut code = 0u32;
        for _ in 0..count {
            let digit = self.next().and_then(|c| c.to_digit(16));
            code = code * 16 + digit.ok_or("incomplete escape")?;
        }
        Ok(code)
    }

    fn class(&mut self) -> Result<Part, String> {
        let negated = self.eat('^');
        let mut out = String::new();
        let mut dotted = false;
        let mut first = true;
        loop {
            let low = match self.next() {
                None => return refused("unterminated character set"),
                Some(']') if !first => break,
                Some('\\') => self.escape(true)?,
                Some(c) => Escape::Char(c),
            };
            first = false;
            let mut high = None;
            if self.peek() == Some('-') && self.chars.get(self.at + 1) != Some(&']') {
                self.at += 1;
                high = Some(match self.next() {
                    None => return refused("unterminated character set"),
                    Some('\\') => self.escape(true)?,
                    Some(c) => Escape::Char(c),
                });
            }
            match (low, high) {
                (Escape::Char(c), None) => {
                    dotted |= DOTTED_I.contains(&c);
                    out.push_str(&literal(c));
                }
                (Escape::Class(class), None) => out.push_str(class),
                (Escape::Char(low), Some(Escape::Char(high))) if low <= high => {
                    dotted |= DOTTED_I.iter().any(|c| (low..=high).contains(c));
                    out.push_str(&format!("{}-{}", literal(low), literal(high)));
                }
                _ => return refused("bad character range"),
            }
        }
        if self.flags.ignore && dotted {
            out.push_str(&DOTTED_I.map(literal).concat());
        }
        let negation = if negated { "^" } else { "" };
        Ok(part(format!("[{negation}{out}]"), 1))
    }

    fn group(&mut self) -> Result<Part, String> {
        self.depth += 1;
        if self.depth > DEEPEST {
            return refused("the pattern is nested too deeply");
        }
        let group = self.opened()?;
        self.depth -= 1;
        Ok(group)
    }

    /// The group after its `(`.
    fn opened(&mut self) -> Result<Part, String> {
        if !self.eat('?') {
            return self.captured(None);
        }
        Ok(match self.next() {
            Some(':') => self.wrapped("(?:")?,
            Some('>') => self.wrapped("(?>")?,
            Some('=') => place_of(self.wrapped("(?=")?),
            Some('!') => place_of(self.wrapped("(?!")?),
            Some('<') => {
                let open = match self.next() {
                    Some('=') => "(?<=",
                    Some('!') => "(?<!",
                    _ => return refused("unknown extension ?<"),
                };
                let inner = self.wrapped(open)?;
                if inner.width.is_none() {
                    return refused("look-behind requires fixed-width pattern");
                }
                place_of(inner)
            }
            Some('P') if self.eat('<') => {
                let name = self.name('>')?;
                if self.names.iter().any(|(n, _)| *n == name) {
                    return refused("redefinition of group name");
                }
                self.captured(Some(name))?
            }
            Some('P') if self.eat('=') => {
                let name = self.name(')')?;
                let Some(&(_, number)) = self.names.iter().find(|(n, _)| *n == name) else {
                    return refused("unknown group name");
                };
                self.reference(number)?
            }
            Some(_) => {
                self.at -= 1;
                self.scoped_flags()?
            }
            None => return refused("unexpected end of pattern"),
        })
    }

    /// `(?i-s:...)`: flags for what is inside only.
    fn scoped_flags(&mut self) -> Result<Part, String> {
        let outer = self.flags;
        let (mut on, mut off) = (String::new(), String::new());
        while let Some(c) = self.peek().filter(|c| "imsx".contains(*c)) {
            set(&mut self.flags, c, true);
            on.push(c);
            self.at += 1;
        }
        if self.eat('-') {
            while let Some(c) = self.peek().filter(|c| "imsx".contains(*c)) {
                set(&mut self.flags, c, false);
                off.push(c);
                self.at += 1;
            }
            if off.is_empty() {
                return refused("missing flag");
            }
        }
        if (on.is_empty() && off.is_empty()) || !self.eat(':') {
            return refused("unknown extension");
        }
        // Only case is left for `fancy-regex` to know: the others are spelled out here.
        let open = match (on.contains('i'), off.contains('i')) {
            (true, _) => "(?i:",
            (_, true) => "(?-i:",
            _ => "(?:",
        };
        let inner = self.wrapped(open);
        self.flags = outer;
        inner
    }

    fn name(&mut self, end: char) -> Result<String, String> {
        let mut name = String::new();
        loop {
            match self.next() {
                Some(c) if c == end => break,
                Some(c) => name.push(c),
                None => return refused("missing the end of a group name"),
            }
        }
        let mut chars = name.chars();
        let first = chars.next().is_some_and(|c| c.is_alphabetic() || c == '_');
        if !first || !chars.all(|c| c.is_alphanumeric() || c == '_') {
            return refused("bad character in group name");
        }
        Ok(name)
    }

    fn captured(&mut self, name: Option<String>) -> Result<Part, String> {
        self.groups.push(false);
        let number = self.groups.len();
        if let Some(name) = name {
            self.names.push((name, number));
        }
        let inner = self.wrapped("(")?;
        self.groups[number - 1] = true;
        Ok(inner)
    }

    fn wrapped(&mut self, open: &str) -> Result<Part, String> {
        let inner = self.alternation()?;
        if !self.eat(')') {
            return refused("missing ), unterminated subpattern");
        }
        Ok(Part {
            out: format!("{open}{})", inner.out),
            width: inner.width,
            repeats: true,
        })
    }
}

/// A look ahead or behind takes no room.
fn place_of(inner: Part) -> Part {
    Part {
        width: Some(0),
        ..inner
    }
}

fn set(flags: &mut Flags, flag: char, to: bool) {
    match flag {
        'i' => flags.ignore = to,
        'm' => flags.multiline = to,
        's' => flags.dotall = to,
        'x' => flags.verbose = to,
        _ => {}
    }
}
