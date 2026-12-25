//! Starts the desktop app from the MCP subprocess, which is the same binary.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[cfg(test)]
mod tests;

pub(super) fn start_app() -> Result<(), String> {
    if !cfg!(feature = "desktop") {
        return Err("this build has no desktop app".to_string());
    }
    let executable = app_executable(
        std::env::current_exe().map_err(|error| error.to_string())?,
        std::env::var_os("APPIMAGE").map(PathBuf::from),
        std::env::var_os("APPDIR").map(PathBuf::from),
    );
    let data_dir = std::env::var(crate::storage_location::ENV_VAR).ok();
    let mut command = launch_command(&executable, data_dir.as_deref());
    // The MCP client owns our pipes: the app must neither read nor hold them.
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        // Closing the client must not take the app down with it.
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    // Reaps the child when it exits.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// An AppImage runs from a mount that goes away with this process, so the image
/// itself has to be started. Its variables are inherited by every child: they
/// are ours only if we run from that mount, and otherwise belong to an MCP
/// client that is an AppImage too.
fn app_executable(current: PathBuf, image: Option<PathBuf>, mount: Option<PathBuf>) -> PathBuf {
    match (image, mount) {
        (Some(image), Some(mount))
            if !mount.as_os_str().is_empty() && current.starts_with(&mount) =>
        {
            image
        }
        _ => current,
    }
}

/// Bundled macOS apps start through Launch Services, so that the app and not
/// the MCP client is responsible for its permission prompts.
fn launch_command(executable: &Path, data_dir: Option<&str>) -> Command {
    let bundle = executable
        .ancestors()
        .find(|path| path.extension().is_some_and(|extension| extension == "app"));
    match bundle {
        Some(bundle) if cfg!(target_os = "macos") => {
            let mut command = Command::new("/usr/bin/open");
            if let Some(data_dir) = data_dir {
                // Launch Services does not pass our environment on.
                command
                    .arg("--env")
                    .arg(format!("{}={data_dir}", crate::storage_location::ENV_VAR));
            }
            command.arg(bundle);
            command
        }
        _ => Command::new(executable),
    }
}
