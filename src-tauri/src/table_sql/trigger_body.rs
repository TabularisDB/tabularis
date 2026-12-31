//! Finds where a `CREATE TRIGGER` statement of a SQLite script ends.

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum State {
    /// Before the first word of a statement.
    #[default]
    Start,
    /// After `CREATE`, or `CREATE TEMP`.
    Create,
    /// In a statement that doesn't create a trigger.
    Other,
    /// In a `CREATE TRIGGER`.
    Trigger,
    /// After a `;` in a `CREATE TRIGGER`.
    Semicolon,
    /// After `; END` in a `CREATE TRIGGER`.
    End,
}

/// Follows the code of a script by the rule of SQLite's `sqlite3_complete()`:
/// a `CREATE TRIGGER` ends at `; END ;`, so the `;` after each statement of
/// its body does not end it.
#[derive(Debug, Default)]
pub(super) struct TriggerBody {
    state: State,
    word: String,
}

impl TriggerBody {
    /// Whether the text read so far stops inside a `CREATE TRIGGER`.
    pub(super) fn is_open(&self) -> bool {
        matches!(self.state, State::Trigger | State::Semicolon | State::End)
    }

    /// Reads one character of code. A comment counts as a space.
    pub(super) fn read(&mut self, ch: char) {
        if ch.is_alphanumeric() || ch == '_' || ch == '$' {
            match self.state {
                State::Start | State::Create | State::Semicolon => self.word.push(ch),
                _ => self.read_other(),
            }
            return;
        }
        self.end_word();
        if ch == ';' {
            self.state = match self.state {
                State::Trigger | State::Semicolon => State::Semicolon,
                _ => State::Start,
            };
        } else if !ch.is_whitespace() {
            self.read_other();
        }
    }

    /// Reads (part of) a quoted value or name.
    pub(super) fn read_quoted(&mut self) {
        self.end_word();
        self.read_other();
    }

    fn end_word(&mut self) {
        if self.word.is_empty() {
            return;
        }
        let word = std::mem::take(&mut self.word);
        let is = |keyword: &str| word.eq_ignore_ascii_case(keyword);
        match self.state {
            State::Start if is("CREATE") => self.state = State::Create,
            State::Create if is("TEMP") || is("TEMPORARY") => {}
            State::Create if is("TRIGGER") => self.state = State::Trigger,
            State::Semicolon if is("END") => self.state = State::End,
            _ => self.read_other(),
        }
    }

    fn read_other(&mut self) {
        self.state = if self.is_open() {
            State::Trigger
        } else {
            State::Other
        };
    }
}

#[cfg(test)]
#[path = "trigger_body_tests.rs"]
mod tests;
