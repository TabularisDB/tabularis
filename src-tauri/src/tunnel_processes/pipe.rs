//! Reads a helper's output without blocking. A process the helper left behind
//! can hold its pipes open long after it exits; a blocking read would keep a
//! thread and the pipe until that process closes them (issue #2010).

use std::io::Read;

#[cfg(unix)]
use std::os::fd::AsRawFd as AsRawPipe;
#[cfg(windows)]
use std::os::windows::io::AsRawHandle as AsRawPipe;

const CHUNK: usize = 64 * 1024;

/// One of a child's output pipes and what was read from it so far. Dropping
/// it closes this end, whoever still holds the other.
pub(super) struct OutputPipe<P> {
    /// `None` once the pipe reached its end.
    pipe: Option<P>,
    output: Vec<u8>,
}

impl<P: Read + AsRawPipe> OutputPipe<P> {
    pub(super) fn new(pipe: Option<P>) -> Self {
        Self {
            pipe,
            output: Vec::new(),
        }
    }

    /// Reads one chunk of what is waiting in the pipe, and returns whether
    /// there was any. Only one, so a command that never stops printing cannot
    /// keep the caller from its deadline.
    pub(super) fn read_waiting(&mut self) -> bool {
        let Some(pipe) = self.pipe.as_mut().filter(|pipe| can_read(*pipe)) else {
            return false;
        };
        let start = self.output.len();
        self.output.resize(start + CHUNK, 0);
        let read = pipe.read(&mut self.output[start..]).unwrap_or(0);
        self.output.truncate(start + read);
        if read == 0 {
            self.pipe = None;
        }
        read > 0
    }

    pub(super) fn ended(&self) -> bool {
        self.pipe.is_none()
    }

    pub(super) fn into_output(self) -> Vec<u8> {
        self.output
    }
}

/// Whether a read returns at once: with data, or because the pipe has ended.
#[cfg(unix)]
fn can_read(pipe: &impl AsRawPipe) -> bool {
    let mut poll = libc::pollfd {
        fd: pipe.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: `poll` is one valid pollfd, and `pipe` keeps its fd open.
    unsafe { libc::poll(&mut poll, 1, 0) > 0 }
}

/// Whether a read returns at once: with data, or because the pipe has ended.
#[cfg(windows)]
fn can_read(pipe: &impl AsRawPipe) -> bool {
    let mut waiting = 0;
    // SAFETY: only the byte count is requested, into a valid `u32`, and
    // `pipe` keeps its handle open.
    let peeked = unsafe {
        windows_sys::Win32::System::Pipes::PeekNamedPipe(
            pipe.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut waiting,
            std::ptr::null_mut(),
        )
    };
    // Peeking fails once the pipe has ended, which the read then reports.
    peeked == 0 || waiting > 0
}
