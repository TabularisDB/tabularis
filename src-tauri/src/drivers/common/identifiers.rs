//! Identifier quoting with the `identifier_quote` a driver declares.

/// Quotes one identifier, doubling any embedded closing quote. `[` closes with
/// `]`, as in SQL Server. An empty `quote` leaves the name as it is.
pub fn quote_identifier(name: &str, quote: &str) -> String {
    if quote.is_empty() {
        return name.to_string();
    }
    let close = if quote == "[" { "]" } else { quote };
    format!("{quote}{}{close}", name.replace(close, &close.repeat(2)))
}
