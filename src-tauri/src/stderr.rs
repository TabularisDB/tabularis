//! Stderr writes that never panic.
//!
//! `std::eprintln!` panics when stderr is a closed pipe. An MCP client that
//! exits (or is killed) before the `--mcp` server leaves the server's stderr
//! pipe without a reader, and with `panic = "abort"` in release builds the
//! next log line or the SIGTERM/SIGHUP handler message aborts the process
//! (SIGABRT, macOS crash report) before plugin drivers are stopped.
//!
//! `lib.rs` loads this module with `#[macro_use]` before every other module,
//! so the `eprintln!` below shadows the standard one crate-wide.

use std::fmt::Arguments;
use std::io::Write;

#[cfg(not(test))]
macro_rules! eprintln {
    () => {
        $crate::stderr::write_line(format_args!(""))
    };
    ($($arg:tt)*) => {
        $crate::stderr::write_line(format_args!($($arg)*))
    };
}

// Unit tests keep the std macro, whose output libtest captures.
#[cfg(test)]
macro_rules! eprintln {
    ($($arg:tt)*) => {
        ::std::eprintln!($($arg)*)
    };
}

/// Write one line to stderr, dropping any I/O error.
#[cfg_attr(test, allow(dead_code))]
pub fn write_line(args: Arguments<'_>) {
    write_line_to(&mut std::io::stderr().lock(), args);
}

fn write_line_to(out: &mut impl Write, args: Arguments<'_>) {
    let _ = out.write_fmt(format_args!("{args}\n"));
}

#[cfg(test)]
mod tests;
