//! The Node.js release Tabularis downloads.
//!
//! To move to another release, change [`VERSION`] and the checksums, copied from
//! `https://nodejs.org/dist/v<version>/SHASUMS256.txt` after checking its
//! signature (`SHASUMS256.txt.sig`) against <https://github.com/nodejs/release-keys>.
//! Stay on an LTS line.

use semver::Version;

const VERSION: Version = Version::new(24, 24, 0);
const DOWNLOAD_ROOT: &str = "https://nodejs.org/dist";

/// Platform names as nodejs.org spells them, with the checksum of the archive.
const CHECKSUMS: &[(&str, &str)] = &[
    (
        "linux-x64",
        "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",
    ),
    (
        "linux-arm64",
        "1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31",
    ),
    (
        "darwin-x64",
        "9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862",
    ),
    (
        "darwin-arm64",
        "b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960",
    ),
    (
        "win-x64",
        "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
    ),
    (
        "win-arm64",
        "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f",
    ),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ArchiveFormat {
    TarXz,
    Zip,
}

#[derive(Clone, Debug)]
pub(super) struct NodeRelease {
    pub version: Version,
    pub platform: String,
    pub url: String,
    pub sha256: String,
    pub format: ArchiveFormat,
}

impl NodeRelease {
    /// `None` where nodejs.org publishes no build that can run: other
    /// architectures, and Linux systems without glibc.
    pub fn for_this_host() -> Option<Self> {
        if cfg!(all(target_os = "linux", not(target_env = "gnu"))) {
            return None;
        }
        let os = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win",
            other => other,
        };
        Self::for_platform(&format!("{os}-{}", arch()?))
    }

    pub fn for_platform(platform: &str) -> Option<Self> {
        let (_, sha256) = CHECKSUMS.iter().find(|(name, _)| *name == platform)?;
        let (format, extension) = if platform.starts_with("win-") {
            (ArchiveFormat::Zip, "zip")
        } else {
            (ArchiveFormat::TarXz, "tar.xz")
        };
        Some(Self {
            version: VERSION,
            platform: platform.to_string(),
            url: format!("{DOWNLOAD_ROOT}/v{VERSION}/node-v{VERSION}-{platform}.{extension}"),
            sha256: sha256.to_string(),
            format,
        })
    }

    /// Folder of this release under the runtimes folder.
    pub fn folder(&self) -> String {
        format!("{}-{}", self.version, self.platform)
    }

    /// Path inside the archive and file name on disk of what is kept: the
    /// executable, and the licence it has to be distributed with.
    pub fn files(&self) -> [(String, &'static str); 2] {
        let root = format!("node-v{}-{}", self.version, self.platform);
        let executable = match self.format {
            ArchiveFormat::TarXz => format!("{root}/bin/{EXECUTABLE}"),
            ArchiveFormat::Zip => format!("{root}/{EXECUTABLE}"),
        };
        [
            (executable, EXECUTABLE),
            (format!("{root}/LICENSE"), "LICENSE"),
        ]
    }
}

pub(super) const EXECUTABLE: &str = if cfg!(windows) { "node.exe" } else { "node" };

/// Architecture of this Tabularis as Node.js names it. Plugin packages are
/// installed for the same one, so Node.js has to match it: a plugin picks its
/// own native binaries from `process.arch`.
pub(super) fn arch() -> Option<&'static str> {
    match std::env::consts::ARCH {
        "x86_64" => Some("x64"),
        "aarch64" => Some("arm64"),
        _ => None,
    }
}
