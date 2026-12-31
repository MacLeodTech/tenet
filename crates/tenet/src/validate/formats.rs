//! The `format` keyword as `calm validate` checks it. The patterns are those of ajv-formats,
//! copied unchanged from calm-cli 1.78.1 (MIT), and run by a JavaScript regex engine.

use serde_json::Value;
use std::cmp::Ordering;

const URI: &str = r##"^(?:[a-z][a-z0-9+\-.]*:)(?:\/?\/(?:(?:[a-z0-9\-._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:(?:[0-9a-f]{1,4}:){6}|::(?:[0-9a-f]{1,4}:){5}|(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){4}|(?:(?:[0-9a-f]{1,4}:){0,1}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){3}|(?:(?:[0-9a-f]{1,4}:){0,2}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){2}|(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?::[0-9a-f]{1,4}:|(?:(?:[0-9a-f]{1,4}:){0,4}[0-9a-f]{1,4})?::)(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?))|(?:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})?::[0-9a-f]{1,4}|(?:(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::)|[Vv][0-9a-f]+\.[a-z0-9\-._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)|(?:[a-z0-9\-._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)(?:\?(?:[a-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[a-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?$"##;
const BYTE: &str = r##"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$"##;

fn found(pattern: &str, flags: &str, text: &str) -> bool {
    regress::Regex::with_flags(pattern, flags).is_ok_and(|r| r.find(text).is_some())
}

fn number(text: &str) -> u32 {
    text.parse().unwrap_or(0)
}

fn date(text: &str) -> bool {
    let shape = r"^(\d\d\d\d)-(\d\d)-(\d\d)$";
    if !found(shape, "", text) {
        return false;
    }
    let (year, month, day) = (
        number(&text[..4]),
        number(&text[5..7]),
        number(&text[8..10]),
    );
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = [
        31,
        28 + u32::from(leap),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    (1..=12).contains(&month) && day >= 1 && day <= days[month as usize - 1]
}

/// A time's parts, the seconds with their fraction, and its offset from UTC in minutes.
fn time_parts(text: &str) -> Option<(i32, i32, f64, Option<i32>)> {
    let shape = r"^(\d\d):(\d\d):(\d\d(?:\.\d+)?)(z|([+-])(\d\d)(?::?(\d\d))?)?$";
    let found = regress::Regex::with_flags(shape, "i").ok()?.find(text)?;
    let part = |i: usize| found.group(i).map_or("", |r| &text[r]);
    let digits = |i: usize| part(i).parse::<i32>().unwrap_or(0);
    let (hours, minutes) = (digits(6), digits(7));
    if hours > 23 || minutes > 59 {
        // Told apart from a time that is in range, so that it is refused.
        return Some((99, 99, 99.0, None));
    }
    let sign = if part(5) == "-" { -1 } else { 1 };
    let offset = (!part(4).is_empty()).then(|| sign * (hours * 60 + minutes));
    Some((digits(1), digits(2), part(3).parse().ok()?, offset))
}

fn time(text: &str, zone: bool) -> bool {
    let Some((hour, minute, second, offset)) = time_parts(text) else {
        return false;
    };
    if zone && offset.is_none() {
        return false;
    }
    if hour <= 23 && minute <= 59 && second < 60.0 {
        return true;
    }
    // A leap second, which falls at the end of a day in UTC.
    let utc = hour * 60 + minute - offset.unwrap_or(0);
    hour < 99 && second < 61.0 && (utc == 23 * 60 + 59 || utc == -1)
}

/// Milliseconds into the day in UTC, where JavaScript could read the time at all.
fn instant(text: &str) -> Option<i64> {
    let (hour, minute, second, offset) = time_parts(text)?;
    let readable = hour <= 23 && minute <= 59 && second < 60.0;
    let minutes = i64::from(hour * 60 + minute - offset.unwrap_or(0));
    readable.then(|| minutes * 60_000 + (second * 1000.0) as i64)
}

/// Days since a fixed day, for ordering dates.
fn day_number(text: &str) -> Option<i64> {
    if !date(text) {
        return None;
    }
    let (mut year, mut month) = (
        i64::from(number(&text[..4])),
        i64::from(number(&text[5..7])),
    );
    if month < 3 {
        year -= 1;
        month += 12;
    }
    let before = year * 365 + year / 4 - year / 100 + year / 400 + (153 * (month - 3) + 2) / 5;
    Some(before + i64::from(number(&text[8..10])))
}

fn split_date_time(text: &str) -> Vec<&str> {
    text.split(|c: char| c == 't' || c == 'T' || c.is_whitespace() || c == '\u{feff}')
        .collect()
}

fn date_time(text: &str, zone: bool) -> bool {
    matches!(split_date_time(text)[..], [d, t] if date(d) && time(t, zone))
}

/// Whether a string has a format. A format nobody knows is not checked.
pub fn string(format: &str, text: &str) -> bool {
    let (pattern, flags) = match format {
        "date" => return date(text),
        "time" => return time(text, true),
        "iso-time" => return time(text, false),
        "date-time" => return date_time(text, true),
        "iso-date-time" => return date_time(text, false),
        "uri" => return text.contains(['/', ':']) && found(URI, "i", text),
        "byte" => (BYTE, "m"),
        "regex" => {
            return !found(r"[^\\]\\Z", "", text) && regress::Regex::new(text).is_ok();
        }
        "duration" => (
            r##"^P(?!$)((\d+Y)?(\d+M)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?|(\d+W)?)$"##,
            "",
        ),
        "uri-reference" => (
            r##"^(?:[a-z][a-z0-9+\-.]*:)?(?:\/?\/(?:(?:[a-z0-9\-._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:(?:[0-9a-f]{1,4}:){6}|::(?:[0-9a-f]{1,4}:){5}|(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){4}|(?:(?:[0-9a-f]{1,4}:){0,1}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){3}|(?:(?:[0-9a-f]{1,4}:){0,2}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){2}|(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?::[0-9a-f]{1,4}:|(?:(?:[0-9a-f]{1,4}:){0,4}[0-9a-f]{1,4})?::)(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?))|(?:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})?::[0-9a-f]{1,4}|(?:(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::)|[Vv][0-9a-f]+\.[a-z0-9\-._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)|(?:[a-z0-9\-._~!$&'"()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})*)*)?(?:\?(?:[a-z0-9\-._~!$&'"()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[a-z0-9\-._~!$&'"()*+,;=:@/?]|%[0-9a-f]{2})*)?$"##,
            "i",
        ),
        "uri-template" => (
            r##"^(?:(?:[^\x00-\x20"'<>%\\^`{|}]|%[0-9a-f]{2})|\{[+#./;?&=,!@|]?(?:[a-z0-9_]|%[0-9a-f]{2})+(?::[1-9][0-9]{0,3}|\*)?(?:,(?:[a-z0-9_]|%[0-9a-f]{2})+(?::[1-9][0-9]{0,3}|\*)?)*\})*$"##,
            "i",
        ),
        "url" => (
            r##"^(?:https?|ftp):\/\/(?:\S+(?::\S*)?@)?(?:(?!(?:10|127)(?:\.\d{1,3}){3})(?!(?:169\.254|192\.168)(?:\.\d{1,3}){2})(?!172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})(?:[1-9]\d?|1\d\d|2[01]\d|22[0-3])(?:\.(?:1?\d{1,2}|2[0-4]\d|25[0-5])){2}(?:\.(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-4]))|(?:(?:[a-z0-9\u{00a1}-\u{ffff}]+-)*[a-z0-9\u{00a1}-\u{ffff}]+)(?:\.(?:[a-z0-9\u{00a1}-\u{ffff}]+-)*[a-z0-9\u{00a1}-\u{ffff}]+)*(?:\.(?:[a-z\u{00a1}-\u{ffff}]{2,})))(?::\d{2,5})?(?:\/[^\s]*)?$"##,
            "iu",
        ),
        "email" => (
            r##"^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$"##,
            "i",
        ),
        "hostname" => (
            r##"^(?=.{1,253}\.?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-0-9a-z]{0,61}[0-9a-z])?)*\.?$"##,
            "i",
        ),
        "ipv4" => (
            r##"^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$"##,
            "",
        ),
        "ipv6" => (
            r##"^((([0-9a-f]{1,4}:){7}([0-9a-f]{1,4}|:))|(([0-9a-f]{1,4}:){6}(:[0-9a-f]{1,4}|((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})|:))|(([0-9a-f]{1,4}:){5}(((:[0-9a-f]{1,4}){1,2})|:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})|:))|(([0-9a-f]{1,4}:){4}(((:[0-9a-f]{1,4}){1,3})|((:[0-9a-f]{1,4})?:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:))|(([0-9a-f]{1,4}:){3}(((:[0-9a-f]{1,4}){1,4})|((:[0-9a-f]{1,4}){0,2}:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:))|(([0-9a-f]{1,4}:){2}(((:[0-9a-f]{1,4}){1,5})|((:[0-9a-f]{1,4}){0,3}:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:))|(([0-9a-f]{1,4}:){1}(((:[0-9a-f]{1,4}){1,6})|((:[0-9a-f]{1,4}){0,4}:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:))|(:(((:[0-9a-f]{1,4}){1,7})|((:[0-9a-f]{1,4}){0,5}:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:)))$"##,
            "i",
        ),
        "uuid" => (
            r##"^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$"##,
            "i",
        ),
        "json-pointer" => (r##"^(?:\/(?:[^~/]|~0|~1)*)*$"##, ""),
        "json-pointer-uri-fragment" => (
            r##"^#(?:\/(?:[a-z0-9_\-.!$&'()*+,;:=@]|%[0-9a-f]{2}|~0|~1)*)*$"##,
            "i",
        ),
        "relative-json-pointer" => (r##"^(?:0|[1-9][0-9]*)(?:#|(?:\/(?:[^~/]|~0|~1)*)*)$"##, ""),
        _ => return true,
    };
    found(pattern, flags, text)
}

/// Whether a number has a format.
pub fn numeric(format: &str, value: &Value) -> bool {
    let whole = value.as_f64().filter(|f| f.fract() == 0.0);
    match format {
        "int32" => whole.is_some_and(|f| (-2147483648.0..=2147483647.0).contains(&f)),
        "int64" => whole.is_some(),
        _ => true,
    }
}

/// How `value` stands to `limit`, for `formatMinimum` and its like.
pub fn compare(format: &str, value: &str, limit: &str) -> Option<Ordering> {
    if value.is_empty() || limit.is_empty() {
        return None;
    }
    let both = |read: &dyn Fn(&str) -> Option<i64>| Some(read(value)?.cmp(&read(limit)?));
    let digits = |text: &str| {
        time_parts(text)?;
        let clock = text.split(['z', 'Z', '+', '-']).next()?;
        Some(clock.replace(':', ""))
    };
    match format {
        "date" => Some(value.cmp(limit)),
        "time" => both(&instant),
        "iso-time" => Some(digits(value)?.cmp(&digits(limit)?)),
        "date-time" => both(&|text| {
            let parts = split_date_time(text);
            Some(day_number(parts.first()?)? * 86_400_000 + instant(parts.get(1)?)?)
        }),
        "iso-date-time" => {
            let (a, b) = (split_date_time(value), split_date_time(limit));
            match a.first()?.cmp(b.first()?) {
                Ordering::Equal => Some(instant(a.get(1)?)?.cmp(&instant(b.get(1)?)?)),
                order => Some(order),
            }
        }
        _ => None,
    }
}
