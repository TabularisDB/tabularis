//! Downloads, checks and unpacks the managed Node.js.
//!
//! Everything happens in a temporary folder next to the final one. The final
//! folder appears with a single rename, after the checksum was verified and the
//! executable ran, so an interrupted download never leaves a partial runtime.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use semver::Version;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use super::release::{self, ArchiveFormat, NodeRelease, EXECUTABLE};
use super::{system, NodeProgress};
use crate::plugins::install_cancellation::{InstallCancellation, INSTALL_CANCELLED_ERROR};

/// Name prefix of the temporary folders.
const TEMP_PREFIX: &str = ".download-";
/// Age after which a temporary folder was left behind by a killed process.
const STALE_TEMP_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// Longest silence from the server before the download fails.
const STALL_TIMEOUT: Duration = Duration::from_secs(60);
/// Longest download, as for a plugin install in the UI.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// The archives are 27-38 MB. A server that keeps sending must not fill the disk.
const MAX_ARCHIVE_BYTES: u64 = 128 * 1024 * 1024;
/// Progress is reported every time this share of the archive has arrived.
const PROGRESS_STEPS: u64 = 50;

/// Managed copies in `dir` that fit this platform.
pub(super) fn installed(dir: &Path, release: &NodeRelease) -> Vec<(Version, PathBuf)> {
    versions(dir)
        .into_iter()
        .filter(|(_, platform, _)| *platform == release.platform)
        .map(|(version, _, folder)| (version, folder.join(EXECUTABLE)))
        .filter(|(_, executable)| executable.is_file())
        .collect()
}

/// Version, platform and path of every runtime folder in `dir`.
fn versions(dir: &Path) -> Vec<(Version, String, PathBuf)> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let (version, platform) = name.to_str()?.split_once('-')?;
            Some((
                Version::parse(version).ok()?,
                platform.to_string(),
                entry.path(),
            ))
        })
        .collect()
}

pub(super) fn remove_outdated(dir: &Path, release: &NodeRelease) {
    if !dir.join(release.folder()).join(EXECUTABLE).is_file() {
        return;
    }
    for (version, _, folder) in versions(dir) {
        if version < release.version {
            remove_folder(&folder);
        }
    }
}

pub(super) fn remove_all(dir: &Path) {
    for (_, _, folder) in versions(dir) {
        remove_folder(&folder);
    }
    // Only when nothing else is in there.
    let _ = fs::remove_dir(dir);
}

fn remove_folder(folder: &Path) {
    // Windows cannot delete an executable that is still running. Removing it
    // first keeps the folder complete in that case.
    let removed = match fs::remove_file(folder.join(EXECUTABLE)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => fs::remove_dir_all(folder),
    };
    match removed {
        Ok(()) => log::info!("Removed unused Node.js runtime {folder:?}"),
        Err(error) => log::warn!("Could not remove Node.js runtime {folder:?}: {error}"),
    }
}

/// Path of the managed executable, after downloading it when it is missing.
pub(super) async fn ensure_installed(
    dir: &Path,
    release: &NodeRelease,
    cancellation: &InstallCancellation,
    progress: &(dyn Fn(NodeProgress) + Send + Sync),
) -> Result<PathBuf, String> {
    let target = dir.join(release.folder());
    let executable = target.join(EXECUTABLE);
    if executable.is_file() {
        return Ok(executable);
    }

    fs::create_dir_all(dir).map_err(|error| format!("Could not create {dir:?}: {error}"))?;
    remove_stale_temp_folders(dir);
    let temp = tempfile::Builder::new()
        .prefix(TEMP_PREFIX)
        .tempdir_in(dir)
        .map_err(|error| format!("Could not write to {dir:?}: {error}"))?;

    log::info!("Downloading Node.js from {}", release.url);
    let archive = temp.path().join("archive");
    download(release, &archive, cancellation, progress).await?;

    cancellation.check()?;
    progress(NodeProgress::Unpacking);
    let staged = temp.path().join("node");
    let unpacking = {
        let (release, staged) = (release.clone(), staged.clone());
        tokio::task::spawn_blocking(move || unpack(&release, &archive, &staged))
    };
    unpacking
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("Could not unpack {}: {error}", release.url))?;

    // Fails here, before anything is installed, on a system this build of
    // Node.js does not support or that forbids running programs from `dir`.
    let node = system::probe(&staged.join(EXECUTABLE))
        .await
        .map_err(|error| {
            format!(
                "Node.js {} was downloaded but does not run on this system ({error})",
                release.version
            )
        })?;
    if node.version != release.version || Some(node.arch.as_str()) != release::arch() {
        return Err(format!(
            "The downloaded Node.js reports {} {} instead of {} {}",
            node.version,
            node.arch,
            release.version,
            release::arch().unwrap_or("unknown")
        ));
    }

    cancellation.check()?;
    publish(&staged, &target).await?;
    log::info!("Node.js {} installed in {target:?}", release.version);
    Ok(executable)
}

async fn download(
    release: &NodeRelease,
    destination: &Path,
    cancellation: &InstallCancellation,
    progress: &(dyn Fn(NodeProgress) + Send + Sync),
) -> Result<(), String> {
    let failed = |reason: String| format!("Could not download {}: {reason}", release.url);
    let stalled = || failed(format!("no data for {} seconds", STALL_TIMEOUT.as_secs()));

    let url = reqwest::Url::parse(&release.url).map_err(|error| failed(error.to_string()))?;
    let request = crate::proxy::app_http_client()?
        .get(url.clone())
        .timeout(DOWNLOAD_TIMEOUT)
        .send();
    let mut response = tokio::select! {
        biased;
        _ = cancellation.cancelled() => return Err(INSTALL_CANCELLED_ERROR.to_string()),
        result = tokio::time::timeout(STALL_TIMEOUT, request) => result
            .map_err(|_| stalled())?
            .map_err(|error| failed(with_causes(&error)))?,
    };
    if response.url().origin() != url.origin() {
        return Err(failed(format!(
            "it redirects to another site, {}",
            response.url().origin().ascii_serialization()
        )));
    }
    if !response.status().is_success() {
        return Err(failed(format!("HTTP {}", response.status())));
    }

    let total = response.content_length();
    let step = (total.unwrap_or(32 * 1024 * 1024) / PROGRESS_STEPS).max(1);
    let mut downloaded = 0_u64;
    let mut reported = 0_u64;
    progress(NodeProgress::Downloading { downloaded, total });

    let write_error = |error: io::Error| format!("Could not write {destination:?}: {error}");
    let mut file = tokio::fs::File::create(destination)
        .await
        .map_err(write_error)?;
    let mut hasher = Sha256::new();
    loop {
        let chunk = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(INSTALL_CANCELLED_ERROR.to_string()),
            result = tokio::time::timeout(STALL_TIMEOUT, response.chunk()) => result
                .map_err(|_| stalled())?
                .map_err(|error| failed(with_causes(&error)))?,
        };
        let Some(chunk) = chunk else { break };
        downloaded += chunk.len() as u64;
        if downloaded > MAX_ARCHIVE_BYTES {
            return Err(failed("the file is larger than expected".to_string()));
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(write_error)?;
        if downloaded - reported >= step {
            reported = downloaded;
            progress(NodeProgress::Downloading { downloaded, total });
        }
    }
    file.flush().await.map_err(write_error)?;

    let actual = format!("{:x}", hasher.finalize());
    if actual != release.sha256 {
        return Err(failed(format!(
            "its SHA-256 is {actual} instead of {}",
            release.sha256
        )));
    }
    Ok(())
}

/// `reqwest` says only "error sending request"; the reason is in the causes.
fn with_causes(error: &(dyn std::error::Error + 'static)) -> String {
    let mut message = error.to_string();
    let mut cause = error.source();
    while let Some(error) = cause {
        message.push_str(": ");
        message.push_str(&error.to_string());
        cause = error.source();
    }
    message
}

/// Extracts only the files the release lists, each to a fixed name, so no path
/// from the archive reaches the disk.
fn unpack(release: &NodeRelease, archive: &Path, destination: &Path) -> io::Result<()> {
    fs::create_dir(destination)?;
    let files = release.files();
    let source = BufReader::new(File::open(archive)?);
    match release.format {
        ArchiveFormat::TarXz => {
            let mut missing = files.to_vec();
            let mut archive = tar::Archive::new(liblzma::read::XzDecoder::new(source));
            for entry in archive.entries()? {
                let mut entry = entry?;
                let path = entry.path()?.into_owned();
                let Some(index) = missing
                    .iter()
                    .position(|(wanted, _)| path.as_path() == Path::new(wanted))
                else {
                    continue;
                };
                let (_, name) = missing.swap_remove(index);
                write_executable(&mut entry, &destination.join(name))?;
                if missing.is_empty() {
                    break;
                }
            }
            if let Some((path, _)) = missing.first() {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("{path} is missing"),
                ));
            }
        }
        ArchiveFormat::Zip => {
            let mut archive = zip::ZipArchive::new(source)?;
            for (path, name) in &files {
                write_executable(&mut archive.by_name(path)?, &destination.join(name))?;
            }
        }
    }
    Ok(())
}

/// Written through to the disk: the rename that follows must not survive a
/// power loss that the contents did not.
fn write_executable(source: &mut impl io::Read, path: &Path) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o755);
    }
    let mut file = options.open(path)?;
    io::copy(source, &mut file)?;
    file.sync_all()
}

/// Moves the finished runtime to its place.
async fn publish(staged: &Path, target: &Path) -> Result<(), String> {
    let mut attempts = 0;
    loop {
        // Another Tabularis process, such as an MCP server, was faster.
        if target.join(EXECUTABLE).is_file() {
            return Ok(());
        }
        // A folder that lost its executable, for example to an antivirus.
        if target.exists() {
            fs::remove_dir_all(target)
                .map_err(|error| format!("Could not replace {target:?}: {error}"))?;
        }
        match fs::rename(staged, target) {
            Ok(()) => return Ok(()),
            // On Windows an antivirus can hold a new executable for a moment.
            Err(_) if attempts < 10 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Err(error) => return Err(format!("Could not create {target:?}: {error}")),
        }
    }
}

fn remove_stale_temp_folders(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let stale = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_some_and(|age| age > STALE_TEMP_AGE);
        if stale && entry.file_name().to_string_lossy().starts_with(TEMP_PREFIX) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
#[path = "install_tests.rs"]
mod tests;
