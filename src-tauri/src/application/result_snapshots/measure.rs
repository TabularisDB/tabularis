//! Sizes of result values: as reply text, and in memory.

use serde_json::{Number, Value};
use std::mem::size_of;

/// `[0]:`, an empty array as TOON writes it.
const TOON_EMPTY_ARRAY: usize = 4;

/// Bytes of `value` in pretty-printed JSON when its line starts at `indent`,
/// or slightly more where TOON is longer: see [`number_bytes`] and
/// [`array_bytes`].
///
/// In a page, whose rows TOON indents one level less than JSON, the value never
/// takes more than this in either format. So one budget holds for both, and
/// pages don't depend on the one a client asks for. A value encoded on its own
/// has no such level to spare and can be longer in TOON.
pub(super) fn text_bytes(value: &Value, indent: usize) -> usize {
    match value {
        Value::Null | Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(number) => number_bytes(number),
        Value::String(text) => string_bytes(text),
        Value::Array(items) => array_bytes(items, indent),
        Value::Object(fields) if fields.is_empty() => 2,
        Value::Object(fields) => {
            let fields: usize = fields
                .iter()
                .map(|(key, value)| {
                    // Newline, indent, key, ": ", value, comma.
                    indent + 6 + string_bytes(key) + text_bytes(value, indent + 2)
                })
                .sum();
            fields + indent + 2
        }
    }
}

/// Like [`text_bytes`]. An empty array in a list is `[]` in JSON and `[0]:` in
/// TOON, which is more than the indent saves.
pub(super) fn array_bytes(items: &[Value], indent: usize) -> usize {
    if items.is_empty() {
        return 2;
    }
    // Newline, indent, item, comma.
    let items: usize = items
        .iter()
        .map(|item| {
            let text = match item {
                Value::Array(inner) if inner.is_empty() => TOON_EMPTY_ARRAY,
                _ => text_bytes(item, indent + 2),
            };
            indent + 4 + text
        })
        .sum();
    items + indent + 2
}

pub(super) fn string_bytes(text: &str) -> usize {
    let escaped: usize = text
        .bytes()
        .map(|byte| match byte {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 2,
            0x00..=0x1f => 6,
            _ => 1,
        })
        .sum();
    escaped + 2
}

/// TOON has no exponents: 1e300 is five bytes in JSON and 301 there.
fn number_bytes(number: &Number) -> usize {
    let json = number.to_string().len();
    match number.as_f64() {
        Some(float) if number.is_f64() => json.max(float.to_string().len()),
        _ => json,
    }
}

/// Memory a row occupies outside its own `Vec` header. An estimate: allocator
/// overhead is not visible from here.
pub(super) fn heap_bytes(items: &Vec<Value>) -> usize {
    items.capacity() * size_of::<Value>() + items.iter().map(value_heap_bytes).sum::<usize>()
}

fn value_heap_bytes(value: &Value) -> usize {
    /// Hash and index slot that a map keeps for each entry.
    const MAP_SLOT: usize = 2 * size_of::<usize>();

    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => 0,
        Value::String(text) => text.capacity(),
        Value::Array(items) => heap_bytes(items),
        Value::Object(fields) => fields
            .iter()
            .map(|(key, value)| {
                size_of::<(String, Value)>() + MAP_SLOT + key.capacity() + value_heap_bytes(value)
            })
            .sum(),
    }
}
