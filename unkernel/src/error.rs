use std::fmt;

/// Typed errors for the Caseyard `unkernel-rs` backend.
#[derive(Debug)]
pub enum Error {
    InvalidInput(String),
    Io(std::io::Error),
    NixBuild(String),
    Vm(String),
    Protocol(String),
    Execution {
        message: String,
        stdout: Vec<u8>,
        stderr: Vec<u8>,
    },
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput(msg) => write!(f, "invalid input: {msg}"),
            Self::Io(err) => write!(f, "I/O error: {err}"),
            Self::NixBuild(msg) => write!(f, "nix build failed: {msg}"),
            Self::Vm(msg) => write!(f, "VM error: {msg}"),
            Self::Protocol(msg) => write!(f, "protocol error: {msg}"),
            Self::Execution { message, .. } => write!(f, "execution failed: {message}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            _ => None,
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}
