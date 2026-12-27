use super::*;

#[test]
fn reads_version_and_architecture() {
    assert_eq!(
        parse_probe("24.24.0 x64\n"),
        Some((Version::new(24, 24, 0), "x64".to_string()))
    );
    assert_eq!(
        parse_probe("Now using node v22\n22.3.0 arm64\n"),
        Some((Version::new(22, 3, 0), "arm64".to_string()))
    );
    for invalid in ["", "24.24.0", "v24 x64", "command not found"] {
        assert_eq!(parse_probe(invalid), None, "{invalid:?}");
    }
}

#[cfg(unix)]
mod scripts {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// An executable named `node` in its own folder that runs `script`.
    fn fake_node(root: &Path, folder: &str, script: &str) -> PathBuf {
        let dir = root.join(folder);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("node");
        std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[tokio::test]
    async fn lists_working_executables_in_path_order() {
        let temp = tempfile::tempdir().unwrap();
        let broken = fake_node(
            temp.path(),
            "broken",
            "echo 'missing libatomic' >&2; exit 127",
        );
        let first = fake_node(temp.path(), "first", "echo 20.1.0 x64");
        let second = fake_node(temp.path(), "second", "echo 24.1.0 arm64");
        let search_path = std::env::join_paths([
            temp.path().join("absent"),
            broken.parent().unwrap().to_path_buf(),
            first.parent().unwrap().to_path_buf(),
            // Listed twice, asked once.
            first.parent().unwrap().to_path_buf(),
            second.parent().unwrap().to_path_buf(),
        ])
        .unwrap();
        let found = installed(&search_path).await;
        assert_eq!(
            found.iter().map(|node| &node.path).collect::<Vec<_>>(),
            [&first, &second]
        );
        assert_eq!(found[1].version, Version::new(24, 1, 0));
        assert_eq!(found[1].arch, "arm64");
        assert_eq!(probe(&broken).await.unwrap_err(), "missing libatomic");
    }

    #[tokio::test]
    async fn an_empty_search_path_finds_nothing() {
        assert_eq!(installed(OsStr::new("")).await, Vec::new());
    }

    #[tokio::test]
    async fn an_answer_that_is_not_a_version_is_an_error() {
        let temp = tempfile::tempdir().unwrap();
        let path = fake_node(temp.path(), "odd", "echo hello");
        assert!(probe(&path).await.unwrap_err().contains("hello"));
    }
}
