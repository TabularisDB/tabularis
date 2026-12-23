use super::*;

fn parts(command: &Command) -> Vec<String> {
    std::iter::once(command.get_program())
        .chain(command.get_args())
        .map(|part| part.to_string_lossy().into_owned())
        .collect()
}

#[test]
fn runs_an_unbundled_binary_directly() {
    let command = launch_command(Path::new("/opt/tabularis/tabularis"), Some("/data"));
    assert_eq!(parts(&command), ["/opt/tabularis/tabularis"]);
}

#[cfg(target_os = "macos")]
#[test]
fn opens_a_macos_bundle_with_the_same_data_folder() {
    let executable = Path::new("/Applications/tabularis.app/Contents/MacOS/tabularis");
    assert_eq!(
        parts(&launch_command(executable, None)),
        ["/usr/bin/open", "/Applications/tabularis.app"]
    );
    assert_eq!(
        parts(&launch_command(executable, Some("/data"))),
        [
            "/usr/bin/open",
            "--env",
            "TABULARIS_DATA_DIR=/data",
            "/Applications/tabularis.app"
        ]
    );
}

#[test]
fn starts_the_appimage_only_when_it_is_our_own() {
    let image = || Some(PathBuf::from("/home/me/App.AppImage"));
    let mount = || Some(PathBuf::from("/tmp/.mount_App1"));
    let inside = PathBuf::from("/tmp/.mount_App1/usr/bin/tabularis");
    let installed = PathBuf::from("/usr/bin/tabularis");

    assert_eq!(
        app_executable(inside.clone(), image(), mount()),
        PathBuf::from("/home/me/App.AppImage")
    );
    // Inherited from an MCP client that is itself an AppImage.
    assert_eq!(
        app_executable(installed.clone(), image(), mount()),
        installed
    );
    // A mount whose name only begins like ours.
    let other = PathBuf::from("/tmp/.mount_App12/usr/bin/tabularis");
    assert_eq!(app_executable(other.clone(), image(), mount()), other);
    // Without a usable mount nothing shows that the image is ours.
    for unknown in [None, Some(PathBuf::new())] {
        assert_eq!(app_executable(inside.clone(), image(), unknown), inside);
    }
    assert_eq!(app_executable(installed.clone(), None, None), installed);
}
