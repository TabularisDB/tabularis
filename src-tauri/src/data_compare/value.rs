//! One value read from a table, and the canonical form it is compared by.

use super::model::{CompareOptions, DisplayValue};
use super::rules::Rule;
use base64::Engine as _;
use chrono::{Duration, NaiveDate, NaiveDateTime, NaiveTime};
use serde::{de, Deserialize, Deserializer};
use serde_json::value::RawValue;
use std::collections::BTreeMap;

/// A value as its database holds it. Exact numbers keep their digits as
/// text: an `f64` would round `bigint` and `numeric` values.
#[derive(Clone, Debug, PartialEq)]
pub enum Cell {
    Null,
    Bool(bool),
    /// An integer or a decimal, in the digits the server printed.
    Number(Box<str>),
    Real(f64),
    Text(Box<str>),
    /// SQLite text whose bytes aren't valid in the database's encoding.
    RawText(Box<[u8]>),
    Bytes(Box<[u8]>),
    /// A value the driver sent only in part (a preview of a large binary).
    /// It can be compared, not written.
    Partial(Box<str>),
    /// A value the driver may have rounded, shifted or not understood on the
    /// way. It is compared as it came, and never written.
    Inexact(Box<Cell>),
}

impl Cell {
    pub fn text(value: impl Into<Box<str>>) -> Self {
        Self::Text(value.into())
    }

    pub fn number(value: impl Into<Box<str>>) -> Self {
        Self::Number(value.into())
    }

    pub fn is_null(&self) -> bool {
        match self {
            Self::Inexact(cell) => cell.is_null(),
            _ => matches!(self, Self::Null),
        }
    }

    /// Memory the value occupies.
    pub fn size(&self) -> usize {
        std::mem::size_of::<Self>()
            + match self {
                Self::Number(text) | Self::Text(text) | Self::Partial(text) => text.len(),
                Self::RawText(bytes) | Self::Bytes(bytes) => bytes.len(),
                Self::Inexact(cell) => cell.size(),
                Self::Null | Self::Bool(_) | Self::Real(_) => 0,
            }
    }

    /// The value for display, at most `limit` characters of it.
    pub fn display(&self, limit: usize) -> Option<DisplayValue> {
        let plain = |text: String| DisplayValue { text, cut: false };
        Some(match self {
            Self::Null => return None,
            Self::Inexact(cell) => return cell.display(limit),
            Self::Bool(value) => plain(value.to_string()),
            Self::Number(text) => plain(text.to_string()),
            Self::Real(value) => plain(format!("{value:?}")),
            Self::Text(text) => {
                let end = text.char_indices().nth(limit).map(|(index, _)| index);
                DisplayValue {
                    text: text[..end.unwrap_or(text.len())].to_string(),
                    cut: end.is_some(),
                }
            }
            Self::RawText(bytes) | Self::Bytes(bytes) => {
                let shown = &bytes[..bytes.len().min(limit / 2)];
                DisplayValue {
                    text: format!("0x{}", hex(shown)),
                    cut: shown.len() < bytes.len(),
                }
            }
            Self::Partial(text) => DisplayValue {
                text: text.chars().take(limit.min(80)).collect(),
                cut: true,
            },
        })
    }
}

/// `BLOB:<size>:<mime>:<base64>`, the form drivers send a binary value in:
/// the size of the whole value, and the bytes that came with it.
pub fn blob_parts(text: &str) -> Option<(usize, Vec<u8>)> {
    let (size, rest) = text.strip_prefix("BLOB:")?.split_once(':')?;
    let (_, data) = rest.split_once(':')?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data);
    Some((size.parse().ok()?, bytes.unwrap_or_default()))
}

/// Whether two values, at least one of them sent only in part, are the same
/// as far as can be told: by their size and what both have of the beginning.
pub fn same_in_part(a: &Cell, b: &Cell) -> bool {
    let parts = |cell: &Cell| match cell {
        Cell::Bytes(bytes) => Some((bytes.len(), bytes.to_vec())),
        Cell::Partial(text) => blob_parts(text),
        _ => None,
    };
    let (Some((a_size, a)), Some((b_size, b))) = (parts(a), parts(b)) else {
        return false;
    };
    let common = a.len().min(b.len());
    a_size == b_size && a[..common] == b[..common]
}

pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02X}");
    }
    out
}

/// Appends the canonical form of `cell` to `out`: a tag for what it is, its
/// length and its content. Under one rule, two values are equal exactly when
/// they append the same bytes. A value the rule can't read keeps its own
/// text, so it only equals the same text.
pub fn write_canonical(cell: &Cell, rule: Rule, options: CompareOptions, out: &mut Vec<u8>) {
    if let Cell::Inexact(cell) = cell {
        return match cell.as_ref() {
            // Not a NULL, whatever it is.
            Cell::Null => append(out, b'?', b""),
            cell => write_canonical(cell, rule, options, out),
        };
    }
    let (tag, text) = match ruled_form(cell, rule, options) {
        Some(form) => form,
        None => match cell {
            Cell::Null | Cell::Inexact(_) => return append(out, b'0', b""),
            Cell::RawText(bytes) => return append(out, b'r', bytes),
            Cell::Bytes(bytes) => return append(out, b'x', bytes),
            Cell::Partial(text) => return append(out, b'p', text.as_bytes()),
            Cell::Text(text) => return append(out, b't', text.as_bytes()),
            Cell::Bool(value) => (b'b', u8::from(*value).to_string()),
            Cell::Number(_) | Cell::Real(_) => {
                (b'n', decimal_of(cell).unwrap_or_else(|| raw_number(cell)))
            }
        },
    };
    append(out, tag, text.as_bytes());
}

/// The form `rule` gives a value. `None` when it has none for this one.
fn ruled_form(cell: &Cell, rule: Rule, options: CompareOptions) -> Option<(u8, String)> {
    match rule {
        Rule::Exact => None,
        Rule::Text | Rule::Char => {
            text_form(cell, rule == Rule::Char, options).map(|text| (b't', text))
        }
        Rule::Number => decimal_of(cell).map(|text| (b'n', text)),
        Rule::Float => float_of(cell).map(|value| (b'f', format!("{value:e}"))),
        Rule::Single => float_of(cell).map(|value| (b'f', single_text(value))),
        Rule::Bool => bool_of(cell).map(|value| (b'b', u8::from(value).to_string())),
        Rule::Date => text_of(cell)
            .and_then(canonical_date)
            .map(|text| (b'd', text)),
        Rule::DateTime => text_of(cell)
            .and_then(canonical_datetime)
            .map(|text| (b'd', text)),
        Rule::Time => text_of(cell)
            .and_then(canonical_time)
            .map(|text| (b'd', text)),
        Rule::Json => json_of(cell).map(|text| (b'j', text)),
        Rule::Uuid => text_of(cell).map(|text| {
            let bare = text.trim_start_matches('{').trim_end_matches('}');
            (b't', bare.to_ascii_lowercase())
        }),
    }
}

/// Whether `rule` calls two values the same.
pub(super) fn same_under(rule: Rule, a: &Cell, b: &Cell) -> bool {
    let form = |cell| {
        let mut out = Vec::new();
        write_canonical(cell, rule, CompareOptions::default(), &mut out);
        out
    };
    form(a) == form(b)
}

fn append(out: &mut Vec<u8>, tag: u8, content: &[u8]) {
    out.push(tag);
    out.extend_from_slice(&(content.len() as u64).to_le_bytes());
    out.extend_from_slice(content);
}

fn raw_number(cell: &Cell) -> String {
    match cell {
        Cell::Number(text) => text.to_string(),
        Cell::Real(value) => value.to_string(),
        _ => String::new(),
    }
}

fn text_of(cell: &Cell) -> Option<&str> {
    match cell {
        Cell::Text(text) => Some(text),
        _ => None,
    }
}

fn text_form(cell: &Cell, padded: bool, options: CompareOptions) -> Option<String> {
    let text = match cell {
        Cell::Null if options.empty_equals_null => "",
        Cell::Text(text) => text,
        _ => return None,
    };
    let text = if options.trim_whitespace {
        text.trim()
    } else if padded {
        text.trim_end_matches(' ')
    } else {
        text
    };
    Some(if options.ignore_case {
        text.to_lowercase()
    } else {
        text.to_string()
    })
}

/// Longest exponent written out as zeros; past it a number keeps its text.
const MAX_EXPONENT: i32 = 400;

/// `-0012.500` and `-1.25e1` are both `-12.5`: no exponent, no leading or
/// trailing zeros, no negative zero. `None` when it isn't a plain number.
pub fn normalize_decimal(text: &str) -> Option<String> {
    let text = text.trim();
    let (negative, rest) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.strip_prefix('+').unwrap_or(text)),
    };
    let (mantissa, exponent) = match rest.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (mantissa, exponent.parse::<i32>().ok()?),
        None => (rest, 0),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if whole.is_empty() && fraction.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
        || !(-MAX_EXPONENT..=MAX_EXPONENT).contains(&exponent)
    {
        return None;
    }
    let mut digits = format!("{whole}{fraction}");
    // Position of the decimal point inside `digits`.
    let mut point = whole.len() as i32 + exponent;
    if point < 0 {
        digits.insert_str(0, &"0".repeat(point.unsigned_abs() as usize));
        point = 0;
    }
    if point as usize > digits.len() {
        digits.push_str(&"0".repeat(point as usize - digits.len()));
    }
    let (whole, fraction) = digits.split_at(point as usize);
    let whole = whole.trim_start_matches('0');
    let fraction = fraction.trim_end_matches('0');
    if whole.is_empty() && fraction.is_empty() {
        return Some("0".to_string());
    }
    let sign = if negative { "-" } else { "" };
    let whole = if whole.is_empty() { "0" } else { whole };
    Some(if fraction.is_empty() {
        format!("{sign}{whole}")
    } else {
        format!("{sign}{whole}.{fraction}")
    })
}

pub(super) fn decimal_of(cell: &Cell) -> Option<String> {
    match cell {
        Cell::Number(text) | Cell::Text(text) => normalize_decimal(text),
        Cell::Real(value) if value.is_finite() => normalize_decimal(&format!("{value:e}")),
        Cell::Bool(value) => Some(u8::from(*value).to_string()),
        _ => None,
    }
}

/// The nearest double, whose shortest text is compared: `0.1` read from a
/// `float` equals `0.10` read from a `numeric`.
pub(super) fn float_of(cell: &Cell) -> Option<f64> {
    let value = match cell {
        Cell::Real(value) => *value,
        Cell::Number(text) | Cell::Text(text) => match text.trim().to_ascii_lowercase().as_str() {
            "nan" => f64::NAN,
            "infinity" | "inf" => f64::INFINITY,
            "-infinity" | "-inf" => f64::NEG_INFINITY,
            other => other.parse().ok()?,
        },
        Cell::Bool(value) => f64::from(u8::from(*value)),
        _ => return None,
    };
    // Negative zero is zero.
    Some(if value == 0.0 { 0.0 } else { value })
}

/// The shortest text of the nearest four-byte float. A number too large for
/// one keeps its own, to stay apart from infinity.
fn single_text(value: f64) -> String {
    let single = value as f32;
    if single == 0.0 {
        "0e0".to_string()
    } else if single.is_infinite() && value.is_finite() {
        format!("{value:e}")
    } else {
        format!("{single:e}")
    }
}

pub(super) fn bool_of(cell: &Cell) -> Option<bool> {
    match cell {
        Cell::Bool(value) => Some(*value),
        Cell::Number(_) | Cell::Real(_) => match decimal_of(cell)?.as_str() {
            "1" => Some(true),
            "0" => Some(false),
            _ => None,
        },
        Cell::Text(text) => match text.to_ascii_lowercase().as_str() {
            "true" | "t" | "1" => Some(true),
            "false" | "f" | "0" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

/// `2024-05-01T10:00:00.500+02:00` as UTC. A time without a zone is taken as
/// it is. `None` for anything else: `infinity`, years before Christ, MySQL's
/// zero dates.
pub fn parse_datetime(text: &str) -> Option<NaiveDateTime> {
    let text = text.trim();
    let date = NaiveDate::parse_from_str(text.get(..10)?, "%Y-%m-%d").ok()?;
    let rest = &text[10..];
    if rest.is_empty() {
        return Some(date.and_time(NaiveTime::MIN));
    }
    let rest = rest.strip_prefix(['T', 't', ' '])?;
    let zone_at = rest.find(['Z', 'z', '+', '-']).unwrap_or(rest.len());
    let (clock, zone) = rest.split_at(zone_at);
    let clock = clock.trim_end();
    let time = ["%H:%M:%S%.f", "%H:%M"]
        .iter()
        .find_map(|format| NaiveTime::parse_from_str(clock, format).ok())?;
    Some(date.and_time(time) - offset(zone)?)
}

/// `Z`, `+02`, `+0200`, `-03:30`, or nothing.
fn offset(zone: &str) -> Option<Duration> {
    let zone = zone.trim();
    if zone.is_empty() || zone.eq_ignore_ascii_case("z") {
        return Some(Duration::zero());
    }
    let (sign, digits) = match zone.as_bytes()[0] {
        b'+' => (1, &zone[1..]),
        b'-' => (-1, &zone[1..]),
        _ => return None,
    };
    let digits = digits.replace(':', "");
    if !matches!(digits.len(), 2 | 4 | 6) || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let part = |at: usize| -> i64 {
        digits
            .get(at..at + 2)
            .and_then(|t| t.parse().ok())
            .unwrap_or(0)
    };
    Some(Duration::seconds(
        sign * (part(0) * 3600 + part(2) * 60 + part(4)),
    ))
}

/// Whether MySQL calls `text` a zero date: `0000-00-00`, or a date without a
/// month or a day.
pub fn is_zero_date(text: &str) -> bool {
    let Some(date) = text.trim().get(..10) else {
        return false;
    };
    let mut parts = date.split('-');
    let mut part = |len: usize| {
        parts
            .next()
            .filter(|part| part.len() == len && part.bytes().all(|b| b.is_ascii_digit()))
    };
    let (Some(year), Some(month), Some(day)) = (part(4), part(2), part(2)) else {
        return false;
    };
    year == "0000" || month == "00" || day == "00"
}

/// `2024-05-01`, or the full moment when the value holds more than a date (a
/// SQLite or Oracle `DATE` column can), so a time is never ignored.
fn canonical_date(text: &str) -> Option<String> {
    let at = parse_datetime(text)?;
    if at.time() == NaiveTime::MIN {
        Some(at.date().to_string())
    } else {
        canonical_datetime(text)
    }
}

/// `2024-05-01 08:00:00.5`: a UTC time without trailing zeros.
pub fn canonical_datetime(text: &str) -> Option<String> {
    let at = parse_datetime(text)?;
    Some(trim_fraction(&at.format("%Y-%m-%d %H:%M:%S%.9f").to_string()).to_string())
}

/// A time of day or a MySQL duration (`-838:59:59.5`), with its seconds and
/// without trailing zeros. Zones are kept as they are.
pub(super) fn canonical_time(text: &str) -> Option<String> {
    let text = text.trim();
    let body = text.strip_prefix('-').unwrap_or(text);
    if !body.contains(':')
        || !body
            .bytes()
            .all(|b| b.is_ascii_digit() || b == b':' || b == b'.')
    {
        return None;
    }
    if body.matches(':').count() == 1 {
        return Some(format!("{text}:00"));
    }
    Some(trim_fraction(text).to_string())
}

fn trim_fraction(text: &str) -> &str {
    if text.contains('.') {
        text.trim_end_matches('0').trim_end_matches('.')
    } else {
        text
    }
}

/// Levels of a document that are read. Reading one takes stack, and what is
/// left of the levels has to be scanned again.
const MAX_JSON_DEPTH: usize = 128;

/// JSON with its object keys sorted and its numbers normalized: the same
/// document whatever the spacing and the order it was stored in. `None` for a
/// document that is nested deeper, or that repeats a key: which of the two
/// counts is up to the reader.
pub(super) fn json_of(cell: &Cell) -> Option<String> {
    let text = match cell {
        Cell::Text(text) | Cell::Number(text) => text,
        // SQLite turns the text `1.5` in a `JSON` column into a number.
        Cell::Real(_) => return decimal_of(cell),
        _ => return None,
    };
    let value: &RawValue = serde_json::from_str(text).ok()?;
    let mut out = String::with_capacity(text.len());
    write_json(value.get(), MAX_JSON_DEPTH, &mut out)?;
    Some(out)
}

/// The fields of an object, by key. Reading one that repeats a key fails.
struct Fields<'a>(BTreeMap<String, &'a RawValue>);

impl<'de: 'a, 'a> Deserialize<'de> for Fields<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> de::Visitor<'de> for Visitor {
            type Value = Fields<'de>;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an object")
            }

            fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Fields<'de>, A::Error> {
                let mut fields = BTreeMap::new();
                while let Some((key, value)) = map.next_entry()? {
                    if fields.insert(key, value).is_some() {
                        return Err(de::Error::custom("a repeated key"));
                    }
                }
                Ok(Fields(fields))
            }
        }
        deserializer.deserialize_map(Visitor)
    }
}

/// Reads through raw values rather than `serde_json::Value`, which would
/// round numbers to an `f64`.
fn write_json(raw: &str, depth: usize, out: &mut String) -> Option<()> {
    let depth = depth.checked_sub(1)?;
    let raw = raw.trim();
    match raw.as_bytes().first()? {
        b'{' => {
            let Fields(fields) = serde_json::from_str(raw).ok()?;
            out.push('{');
            for (index, (key, value)) in fields.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).ok()?);
                out.push(':');
                write_json(value.get(), depth, out)?;
            }
            out.push('}');
        }
        b'[' => {
            let items: Vec<&RawValue> = serde_json::from_str(raw).ok()?;
            out.push('[');
            for (index, value) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json(value.get(), depth, out)?;
            }
            out.push(']');
        }
        b'"' => {
            // Escapes differ (`\u00e9` and `é`), the text doesn't.
            let text: String = serde_json::from_str(raw).ok()?;
            out.push_str(&serde_json::to_string(&text).ok()?);
        }
        b'-' | b'0'..=b'9' => {
            out.push_str(&normalize_decimal(raw).unwrap_or_else(|| raw.to_string()))
        }
        _ => out.push_str(raw),
    }
    Some(())
}
