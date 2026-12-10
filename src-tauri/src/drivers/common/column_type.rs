/// Returns the full declared type of a column (`varchar(255)`,
/// `decimal(10,2)`, `int unsigned`) when it says more than the base
/// `data_type`, and `None` when it is empty or only repeats it, so
/// `TableColumn::full_type` stays absent for plain types like `text` (#1277).
pub fn full_type_if_distinct(data_type: &str, full_type: Option<String>) -> Option<String> {
    let full_type = full_type?;
    let full_type = full_type.trim();
    if full_type.is_empty() || full_type.eq_ignore_ascii_case(data_type.trim()) {
        return None;
    }
    Some(full_type.to_string())
}

/// The marker a spatial column carries when its reference system could not be
/// read: `point SRID unknown`.
///
/// MySQL keeps the reference system of a spatial column in an attribute of the
/// column definition. When the driver cannot read that attribute, the column
/// is marked instead of being reported as a column without a reference
/// system, so nothing is written into it blind.
///
/// The marker is not a MySQL declaration, so it can never be written back as
/// one: the paths that build a statement from a full type strip it, and the
/// ones that would restate such a column refuse the change.
pub const SRID_UNKNOWN_MARKER: &str = "SRID unknown";

/// Whether the full type carries the unknown marker.
pub fn full_type_has_unknown_srid(full_type: &str) -> bool {
    // The marker may be followed by whitespace: the frontend reads it the same
    // way, so both sides agree on what carries it.
    let trimmed = full_type.trim_end();
    let Some(tail) = trimmed.get(trimmed.len().saturating_sub(SRID_UNKNOWN_MARKER.len())..) else {
        return false;
    };
    if !tail.eq_ignore_ascii_case(SRID_UNKNOWN_MARKER) {
        return false;
    }
    // The marker belongs to the type in front of it, not to a member that
    // happens to say "SRID unknown".
    let head = trimmed[..trimmed.len() - SRID_UNKNOWN_MARKER.len()].trim_end();
    head.ends_with(|c: char| c.is_alphanumeric() || c == '_')
}

/// The full type without the unknown marker: the type the column declares.
pub fn full_type_without_unknown_srid(full_type: &str) -> String {
    if !full_type_has_unknown_srid(full_type) {
        return full_type.to_string();
    }
    let trimmed = full_type.trim_end();
    let marker_start = trimmed.len().saturating_sub(SRID_UNKNOWN_MARKER.len());
    trimmed[..marker_start].trim().to_string()
}

/// The code that marks an error about a spatial column whose reference system
/// could not be read.
///
/// The frontend translates an error that carries the code, so the user reads a
/// translated message instead of the backend's text.
pub const UNKNOWN_SRID_ERROR_CODE: &str = "unknown_srid";

/// The error for a change that would restate the definition of a spatial
/// column whose reference system could not be read.
///
/// The error carries the code, so the frontend can translate it.
pub fn unknown_srid_error() -> String {
    format!(
        "{UNKNOWN_SRID_ERROR_CODE}: the reference system of the column could not be read, \
         so its definition cannot be restated"
    )
}

/// Whether the text carries the unknown marker anywhere.
///
/// A statement that carries the marker would write it to the database as a
/// declaration, so the marker must never reach one. The marker counts when it
/// sits behind a type name (`point SRID unknown`), so a type that only says
/// the words in a member (`enum('SRID unknown','none')`) does not.
///
/// The words inside a quoted literal or identifier do not count either: a
/// comment (`COMMENT 'the SRID unknown marker'`) or a name may say them
/// without naming a reference system. Only the type of a column does.
pub fn contains_unknown_srid(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let marker = SRID_UNKNOWN_MARKER.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let marker_bytes = marker.as_bytes();
    let mut index = 0;
    // The marker is only a marker outside a quoted literal or identifier.
    let mut quote: Option<u8> = None;
    while index < bytes.len() {
        let byte = bytes[index];
        if let Some(open) = quote {
            if byte == open {
                // A doubled backtick inside an identifier is the identifier's
                // own escape, not the end of it.
                if open == b'`' && bytes.get(index + 1) == Some(&b'`') {
                    index += 2;
                    continue;
                }
                quote = None;
            } else if byte == b'\\' && open != b'`' {
                // An escaped character inside a literal.
                index += 2;
                continue;
            }
            index += 1;
            continue;
        }
        if matches!(byte, b'\'' | b'"' | b'`') {
            quote = Some(byte);
            index += 1;
            continue;
        }
        if bytes.len() >= index + marker_bytes.len()
            && &bytes[index..index + marker_bytes.len()] == marker_bytes
        {
            let at = index;
            let end = at + marker_bytes.len();
            // The marker names a reference system: it sits behind a type name.
            let behind_type = at >= 2 && bytes[at - 1] == b' ' && is_name_byte(bytes[at - 2]);
            // "SRID unknowns" is not the marker.
            let ends_a_name = end < bytes.len() && is_name_byte(bytes[end]);
            if behind_type && !ends_a_name {
                return true;
            }
        }
        index += 1;
    }
    false
}

/// Whether the byte is part of a name.
fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}
