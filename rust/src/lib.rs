//! Async CLI cases in fresh `unkernel-rs` NixOS EROFS guests cloned from live RAM snapshots.
//!
//! ```no_run
//! use caseyard::{Command, CommandResult, ScopeError, UnkernelOptions, with_environment};
//! # async fn example() -> Result<(), ScopeError<caseyard::Error>> {
//! with_environment(&UnkernelOptions::default(), |env| async move {
//!     let actual = env.run(Command::new(["echo", "hello"])).await?;
//!     assert_eq!(actual,
//!         CommandResult { exit_code: 0, stdout: b"hello\n".to_vec(), stderr: vec![] });
//!     Ok(())
//! }).await?;
//! # Ok(()) }
//! ```
mod driver;
mod snapshot;
mod terminal;
pub mod unkernel;

pub use snapshot::{FilesystemSnapshot, PathState};
pub use terminal::{
    TerminalChannel, TerminalFailureObservation, TerminalObservation, TerminalOptions,
    TerminalOutput, TerminalSession, TerminalSettings, TerminalSignal, TerminalStatus,
};
pub use unkernel::{
    DEFAULT_FLAKE_ATTR, DEFAULT_FLAKE_REF, Environment, PreparedUnkernelImage, UnkernelOptions,
    prepare_image, with_environment,
};

use std::{fmt, future::Future, time::Duration};
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;

pub(crate) const CASE_BUDGET: Duration = Duration::from_secs(60);
pub(crate) const CLEANUP_LOCK_BUDGET: Duration = Duration::from_secs(30);

/// Argv, optional process working directory, and `KEY=value` environment entries.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Command {
    pub args: Vec<String>,
    pub working_dir: Option<String>,
    pub env: Vec<String>,
}
impl Command {
    pub fn new(args: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            args: args.into_iter().map(Into::into).collect(),
            ..Self::default()
        }
    }
    /// Validate the executable and reject NUL bytes or malformed environment entries.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] for an empty executable, NUL input, or an
    /// environment entry without a nonempty key and `=` separator.
    pub fn validate(&self) -> Result<(), Error> {
        if self.args.first().is_none_or(String::is_empty) {
            return Err(Error::InvalidInput("empty executable".into()));
        }
        for value in self
            .args
            .iter()
            .chain(self.working_dir.iter())
            .chain(self.env.iter())
        {
            valid(value)?;
        }
        for entry in &self.env {
            environment_entry(entry)?;
        }
        Ok(())
    }
}
pub(crate) fn environment_entry(entry: &str) -> Result<(&str, &str), Error> {
    entry
        .split_once('=')
        .filter(|(key, _)| !key.is_empty())
        .ok_or_else(|| Error::InvalidInput("environment entry must be KEY=value".into()))
}

/// Successful execution, including application failure exit codes.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CommandResult {
    pub exit_code: i64,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Physical path kind. Symbolic links are classified before their targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathKind {
    Missing,
    RegularFile,
    Directory,
    Symlink,
    Other,
}

/// Bytes captured before execution failed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PartialOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

#[derive(Debug)]
pub enum ExecutionFailure {
    Deadline,
    Cancelled,
    Io(std::io::Error),
    Protocol(String),
}

/// Typed failures retain cleanup failures alongside the original case error.
#[derive(Debug)]
pub enum Error {
    InvalidInput(String),
    Unsupported(String),
    Execution {
        failure: ExecutionFailure,
        output: PartialOutput,
    },
    Driver {
        message: String,
        observation: Option<Box<TerminalFailureObservation>>,
    },
    Archive(std::io::Error),
    Deadline,
    Cancelled,
    Cleanup {
        resource: String,
        cause: Box<Error>,
    },
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Archive(e)
            | Self::Execution {
                failure: ExecutionFailure::Io(e),
                ..
            } => Some(e),
            Self::Cleanup { cause, .. } => Some(cause),
            _ => None,
        }
    }
}
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::Archive(error)
    }
}

pub(crate) fn valid(value: &str) -> Result<(), Error> {
    if value.contains('\0') {
        Err(Error::InvalidInput("NUL input".into()))
    } else {
        Ok(())
    }
}
pub(crate) fn path_valid(value: &str) -> Result<(), Error> {
    valid(value)?;
    if value.is_empty() {
        Err(Error::InvalidInput("empty path".into()))
    } else {
        Ok(())
    }
}

/// Scoped lifecycle failure preserving the caller's concrete callback error.
#[derive(Debug)]
pub enum ScopeError<E> {
    Infrastructure(Error),
    Callback(E),
    Cleanup {
        prior: Option<Box<ScopeError<E>>>,
        errors: Vec<Error>,
    },
}
impl<E: fmt::Display> fmt::Display for ScopeError<E> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Infrastructure(error) => error.fmt(f),
            Self::Callback(error) => error.fmt(f),
            Self::Cleanup { prior, errors } => {
                if let Some(prior) = prior {
                    write!(f, "{prior}; ")?;
                }
                write!(f, "cleanup failed: {errors:?}")
            }
        }
    }
}
impl<E: std::error::Error + 'static> std::error::Error for ScopeError<E> {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Infrastructure(error) => Some(error),
            Self::Callback(error) => Some(error),
            Self::Cleanup { prior, errors } => prior.as_deref().map_or_else(
                || errors.first().map(|error| error as &dyn std::error::Error),
                |prior| Some(prior as &dyn std::error::Error),
            ),
        }
    }
}

pub(crate) fn file_archive(
    name: &std::ffi::OsStr,
    bytes: &[u8],
    mode: u32,
) -> Result<Vec<u8>, Error> {
    let mut header = tar::Header::new_gnu();
    header.set_size(bytes.len() as u64);
    header.set_mode(mode);
    header.set_cksum();
    let mut archive = tar::Builder::new(Vec::new());
    archive.append_data(&mut header, name, bytes)?;
    Ok(archive.into_inner()?)
}

pub(crate) async fn bounded<T>(
    deadline: Instant,
    cancel: &CancellationToken,
    future: impl Future<Output = Result<T, Error>>,
) -> Result<T, Error> {
    if cancel.is_cancelled() {
        return Err(Error::Cancelled);
    }
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(Error::Cancelled),
        outcome = timeout_at(deadline, future) => outcome.map_err(|_| Error::Deadline)?,
    }
}

pub(crate) struct CancelOnDrop(pub(crate) CancellationToken);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

pub(crate) fn combine_scope<T, E>(
    result: Result<T, ScopeError<E>>,
    errors: Vec<Error>,
) -> Result<T, ScopeError<E>> {
    if errors.is_empty() {
        result
    } else {
        Err(ScopeError::Cleanup {
            prior: result.err().map(Box::new),
            errors,
        })
    }
}

#[cfg(test)]
#[path = "lib_test.rs"]
mod tests;
