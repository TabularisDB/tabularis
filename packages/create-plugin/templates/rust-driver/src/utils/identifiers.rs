//! SQL identifier quoting.

/// Quote an identifier using the given opening quote character. `[` closes
/// with `]`; any other character closes with itself. Occurrences of the closing
/// character inside the identifier are doubled to escape them.
///
/// ```
/// assert_eq!(quote_identifier("users", '"'), "\"users\"");
/// assert_eq!(quote_identifier("weird\"name", '"'), "\"weird\"\"name\"");
/// assert_eq!(quote_identifier("items", '`'),  "`items`");
/// assert_eq!(quote_identifier("items", '['),  "[items]");
/// ```
pub fn quote_identifier(name: &str, quote: char) -> String {
    let close = if quote == '[' { ']' } else { quote };
    let mut out = String::with_capacity(name.len() + 2);
    out.push(quote);
    for c in name.chars() {
        if c == close {
            out.push(close);
        }
        out.push(c);
    }
    out.push(close);
    out
}

#[cfg(test)]
mod tests {
    use super::quote_identifier;

    #[test]
    fn quotes_plain_names() {
        assert_eq!(quote_identifier("users", '"'), "\"users\"");
        assert_eq!(quote_identifier("users", '`'), "`users`");
        assert_eq!(quote_identifier("users", '['), "[users]");
    }

    #[test]
    fn escapes_embedded_quotes() {
        assert_eq!(quote_identifier("a\"b", '"'), "\"a\"\"b\"");
        assert_eq!(quote_identifier("a`b", '`'), "`a``b`");
        assert_eq!(quote_identifier("a]b", '['), "[a]]b]");
        assert_eq!(quote_identifier("a[b", '['), "[a[b]");
    }

    #[test]
    fn handles_empty() {
        assert_eq!(quote_identifier("", '"'), "\"\"");
    }
}
