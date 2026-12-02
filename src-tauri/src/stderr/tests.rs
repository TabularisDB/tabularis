use super::write_line_to;
use std::io::{self, Write};

struct ClosedPipe;

impl Write for ClosedPipe {
    fn write(&mut self, _: &[u8]) -> io::Result<usize> {
        Err(io::Error::from(io::ErrorKind::BrokenPipe))
    }

    fn flush(&mut self) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::BrokenPipe))
    }
}

#[test]
fn write_line_to_closed_pipe_returns_without_panicking() {
    // given
    let mut out = ClosedPipe;

    // when
    write_line_to(&mut out, format_args!("[MCP] Received signal {}", 15));

    // then: reaching this point means no panic
}

#[test]
fn write_line_to_appends_newline() {
    // given
    let mut out = Vec::new();

    // when
    write_line_to(&mut out, format_args!("[LOG] {}", "ready"));

    // then
    assert_eq!(out, b"[LOG] ready\n");
}
