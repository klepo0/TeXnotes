//! Syncs a TeXnotes notebook through a Git repository, such as a private
//! repository on GitHub.
//!
//! The repository is a bare one in the app's data folder, not a `.git`
//! folder in the notebook: the notebook can live where Git cannot work
//! (Android's shared storage goes through [`cairn_core::VaultFs`]), and the
//! notebook folder keeps no Git files of its own. Each sync
//!
//! 1. commits what changed in the notebook since the last sync,
//! 2. fetches the branch from the remote,
//! 3. merges, file by file: an edit on one side only is taken; text edited
//!    on both sides is merged line by line; anything else edited on both
//!    sides keeps this device's version and saves the other as a conflict
//!    copy, as Cairn's sync did,
//! 4. writes what came from the remote into the notebook, never over an
//!    edit made since step 1 (that keeps the edit and saves the incoming
//!    version as a conflict copy), and
//! 5. pushes; if someone pushed meanwhile, it goes again from step 2.
//!
//! Files and folders whose names start with a dot are not synced, as
//! before: the `.cairn` settings folder stays on each device. Such files in
//! the repository (`.gitignore`, `.github/`) are kept there as they are.

pub mod engine;
pub mod github;
mod http;
mod merge;

pub use engine::{GitEngine, GitSettings, HistoryEntry, Skipped, SyncReport};
pub use http::TIMED_OUT;
pub use merge::merge_text;

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error("sync was cancelled")]
    Cancelled,
    #[error("the repository refused the access token. Check that the token has not expired and that it may read and write this repository's contents")]
    Unauthorized,
    #[error("there is no repository at this address, or the token cannot see it. Check the URL, and that the token was given access to this repository")]
    NotFound,
    #[error("there is no Git repository at this address. Check the URL")]
    NotGit,
    #[error("cannot reach the repository: {0}")]
    Network(String),
    /// The remote refused the push for a reason other than newer commits
    /// (a protected branch, a file it does not take).
    #[error("the repository did not take the notes: {0}")]
    Refused(String),
    #[error("Git error: {0}")]
    Git(String),
    /// The vault folder has no files, but the repository has some: it may
    /// have been moved or renamed, or its storage is not mounted. Pushing
    /// that would delete every note on every device.
    #[error("the notebook folder looks empty or missing, so nothing was synced. If you deleted every note on purpose, add a note and sync again")]
    VaultEmpty,
    #[error("someone else kept sending changes to the repository at the same time, so this device's changes were not sent yet; the next sync tries again")]
    Busy,
    #[error("GitHub sign-in failed: {0}")]
    SignIn(String),
    /// The GitHub sign-in ran out (refresh token expired or revoked).
    #[error("the GitHub sign-in has run out. Sign in with GitHub again in Settings")]
    SignedOut,
    #[error("local error: {0}")]
    Local(String),
    #[error("sync is not set up for this notebook")]
    NotConfigured,
}

impl From<cairn_core::CoreError> for SyncError {
    fn from(e: cairn_core::CoreError) -> Self {
        match e {
            cairn_core::CoreError::Io(m) => SyncError::Local(m),
            e => SyncError::Local(e.to_string()),
        }
    }
}

impl From<std::io::Error> for SyncError {
    fn from(e: std::io::Error) -> Self {
        SyncError::Local(cairn_core::error::os_text(&e))
    }
}

impl From<git2::Error> for SyncError {
    fn from(e: git2::Error) -> Self {
        SyncError::Git(e.message().to_string())
    }
}
