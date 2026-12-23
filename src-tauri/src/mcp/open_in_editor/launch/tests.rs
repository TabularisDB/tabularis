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
