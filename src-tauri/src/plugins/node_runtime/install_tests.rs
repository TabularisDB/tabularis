use super::*;
use axum::{
    body::Body,
    http::StatusCode,
    response::{IntoResponse, Redirect},
    routing::get,
    Router,
};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};

/// Serves `router` on a local port and returns its address.
async fn serve(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{address}")
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// What the fake `node` answers when it is asked for its version.
fn answer(release: &NodeRelease) -> String {
    format!("{} {}", release.version, release::arch().unwrap())
}

/// The release of this host, served from `url` with the content `archive`.
fn release_at(url: String, archive: &[u8]) -> NodeRelease {
    NodeRelease {
        url,
        sha256: sha256(archive),
        ..NodeRelease::for_this_host().unwrap()
    }
}

fn tar_xz(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut builder = tar::Builder::new(liblzma::write::XzEncoder::new(Vec::new(), 1));
    for (path, content) in files {
        let mut header = tar::Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o755);
        builder.append_data(&mut header, path, *content).unwrap();
    }
    builder.into_inner().unwrap().finish().unwrap()
}

fn zip_archive(files: &[(&str, &[u8])]) -> Vec<u8> {
    use std::io::Write;
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (path, content) in files {
        writer
            .start_file(*path, zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(content).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

#[test]
fn unpacks_only_the_executable_and_the_licence() {
    for platform in ["linux-x64", "darwin-arm64", "win-x64"] {
        let release = NodeRelease::for_platform(platform).unwrap();
        let [(executable, name), (licence, _)] = release.files();
        let root = executable.split('/').next().unwrap().to_string();
        let npm = format!("{root}/bin/npm");
        let files: [(&str, &[u8]); 3] = [
            (&npm, b"npm"),
            (&executable, b"program"),
            (&licence, b"licence"),
        ];
        let archive = match release.format {
            ArchiveFormat::TarXz => tar_xz(&files),
            ArchiveFormat::Zip => zip_archive(&files),
        };
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("archive");
        fs::write(&path, archive).unwrap();

        let destination = temp.path().join("node");
        unpack(&release, &path, &destination).unwrap();
        assert_eq!(names(&destination), ["LICENSE", name], "{platform}");
        assert_eq!(fs::read(destination.join(name)).unwrap(), b"program");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(destination.join(name)).unwrap().permissions();
            assert_eq!(mode.mode() & 0o700, 0o700);
        }
    }
}

#[test]
fn an_archive_without_the_executable_is_an_error() {
    for platform in ["linux-x64", "win-x64"] {
        let release = NodeRelease::for_platform(platform).unwrap();
        let archive = match release.format {
            ArchiveFormat::TarXz => tar_xz(&[("other/bin/node", b"program")]),
            ArchiveFormat::Zip => zip_archive(&[("other/node.exe", b"program")]),
        };
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("archive");
        fs::write(&path, archive).unwrap();
        assert!(unpack(&release, &path, &temp.path().join("node")).is_err());
    }
}

/// A download that must fail and leave `dir` without any runtime.
async fn failure(release: &NodeRelease) -> String {
    let temp = tempfile::tempdir().unwrap();
    let error = ensure_installed(temp.path(), release, &InstallCancellation::new(), &|_| {})
        .await
        .unwrap_err();
    assert_eq!(names(temp.path()), Vec::<String>::new(), "{error}");
    error
}

#[tokio::test]
async fn a_changed_archive_is_refused() {
    let base = serve(Router::new().route("/node", get(|| async { "tampered" }))).await;
    let release = release_at(format!("{base}/node"), b"original");
    let error = failure(&release).await;
    assert!(error.contains(&sha256(b"original")), "{error}");
    assert!(error.contains(&sha256(b"tampered")), "{error}");
}

#[tokio::test]
async fn server_errors_and_unreachable_servers_are_reported() {
    let base = serve(Router::new().route("/node", get(|| async { StatusCode::FORBIDDEN }))).await;
    let error = failure(&release_at(format!("{base}/node"), b"")).await;
    assert!(error.contains("HTTP 403"), "{error}");

    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = closed.local_addr().unwrap();
    drop(closed);
    let error = failure(&release_at(format!("http://{address}/node"), b"")).await;
    assert!(error.contains("Could not download"), "{error}");
    // Not only "error sending request".
    assert!(error.to_lowercase().contains("connect"), "{error}");
}

#[tokio::test]
async fn a_redirect_to_another_site_is_refused() {
    let other = serve(Router::new().route("/node", get(|| async { "archive" }))).await;
    let target = format!("{other}/node");
    let base = serve(Router::new().route(
        "/node",
        get(move || async move { Redirect::temporary(&target) }),
    ))
    .await;
    let error = failure(&release_at(format!("{base}/node"), b"archive")).await;
    assert!(error.contains("redirects to another site"), "{error}");
}

#[tokio::test]
async fn an_interrupted_download_leaves_nothing_behind() {
    let base = serve(Router::new().route(
        "/node",
        get(|| async {
            let chunks = futures::stream::iter([
                Ok(bytes::Bytes::from_static(b"first part")),
                Err(io::Error::new(io::ErrorKind::ConnectionReset, "gone")),
            ]);
            Body::from_stream(chunks).into_response()
        }),
    ))
    .await;
    let error = failure(&release_at(format!("{base}/node"), b"")).await;
    assert!(error.contains("Could not download"), "{error}");
}

#[tokio::test]
async fn cancelling_stops_a_download_that_never_ends() {
    let base = serve(Router::new().route(
        "/node",
        get(|| async {
            let endless = futures::stream::once(async { Ok::<_, io::Error>("start") });
            use futures::StreamExt;
            Body::from_stream(endless.chain(futures::stream::pending())).into_response()
        }),
    ))
    .await;
    let release = release_at(format!("{base}/node"), b"");
    let temp = tempfile::tempdir().unwrap();
    let guard = crate::plugins::install_cancellation::begin("node-runtime-cancel-test").unwrap();
    let error = ensure_installed(temp.path(), &release, guard.cancellation(), &|progress| {
        // The first bytes are here: the user presses Cancel now.
        assert!(matches!(progress, NodeProgress::Downloading { .. }));
        crate::plugins::install_cancellation::cancel("node-runtime-cancel-test");
    })
    .await
    .unwrap_err();
    assert_eq!(error, INSTALL_CANCELLED_ERROR);
    assert_eq!(names(temp.path()), Vec::<String>::new());
}

/// Unix only: there the fake `node` can be a script.
#[cfg(unix)]
mod installs {
    use super::*;

    /// An archive whose `node` runs `script`.
    fn archive_with(script: &str) -> Vec<u8> {
        let release = NodeRelease::for_this_host().unwrap();
        let [(executable, _), (licence, _)] = release.files();
        tar_xz(&[
            (&executable, format!("#!/bin/sh\n{script}\n").as_bytes()),
            (&licence, b"licence"),
        ])
    }

    async fn serve_counted(archive: Vec<u8>) -> (String, Arc<AtomicUsize>) {
        let requests = Arc::new(AtomicUsize::new(0));
        let counter = requests.clone();
        let base = serve(Router::new().route(
            "/node",
            get(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                let archive = archive.clone();
                async move { archive }
            }),
        ))
        .await;
        (format!("{base}/node"), requests)
    }

    #[tokio::test]
    async fn installs_once_and_reports_progress() {
        let host = NodeRelease::for_this_host().unwrap();
        let archive = archive_with(&format!("echo {}", answer(&host)));
        let (url, requests) = serve_counted(archive.clone()).await;
        let release = release_at(url, &archive);
        let temp = tempfile::tempdir().unwrap();
        // The folder of a runtime that lost its executable is replaced.
        fs::create_dir_all(temp.path().join(release.folder())).unwrap();

        let steps = Mutex::new(Vec::new());
        let progress = |step| steps.lock().unwrap().push(step);
        let cancellation = InstallCancellation::new();
        let first = ensure_installed(temp.path(), &release, &cancellation, &progress)
            .await
            .unwrap();
        assert_eq!(names(temp.path()), [release.folder()]);
        assert_eq!(names(first.parent().unwrap()), ["LICENSE", EXECUTABLE]);
        assert_eq!(
            installed(temp.path(), &release),
            [(release.version.clone(), first.clone())]
        );

        let steps = steps.into_inner().unwrap();
        let total = Some(archive.len() as u64);
        let start = NodeProgress::Downloading {
            downloaded: 0,
            total,
        };
        assert_eq!(steps.first(), Some(&start));
        assert_eq!(steps.last(), Some(&NodeProgress::Unpacking));
        assert!(steps.contains(&NodeProgress::Downloading {
            downloaded: archive.len() as u64,
            total
        }));

        let second = ensure_installed(temp.path(), &release, &cancellation, &|_| {})
            .await
            .unwrap();
        assert_eq!(first, second);
        assert_eq!(requests.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_runtime_that_does_not_run_here_is_not_installed() {
        let archive = archive_with("echo 'version GLIBC_2.99 not found' >&2; exit 1");
        let (url, _) = serve_counted(archive.clone()).await;
        let error = failure(&release_at(url, &archive)).await;
        assert!(error.contains("does not run on this system"), "{error}");
        assert!(error.contains("GLIBC_2.99"), "{error}");
    }

    #[tokio::test]
    async fn a_runtime_of_another_architecture_is_not_installed() {
        let host = NodeRelease::for_this_host().unwrap();
        let archive = archive_with(&format!("echo {} mips", host.version));
        let (url, _) = serve_counted(archive.clone()).await;
        let error = failure(&release_at(url, &archive)).await;
        assert!(error.contains("mips"), "{error}");
    }
}

#[test]
fn only_old_temporary_folders_are_removed() {
    let temp = tempfile::tempdir().unwrap();
    let old = SystemTime::now() - STALE_TEMP_AGE - Duration::from_secs(60);
    for name in [".download-old", ".download-new", "24.0.0-linux-x64"] {
        fs::create_dir(temp.path().join(name)).unwrap();
    }
    for name in [".download-old", "24.0.0-linux-x64"] {
        filetime::set_file_mtime(temp.path().join(name), old.into()).unwrap();
    }
    remove_stale_temp_folders(temp.path());
    assert_eq!(names(temp.path()), [".download-new", "24.0.0-linux-x64"]);
}
