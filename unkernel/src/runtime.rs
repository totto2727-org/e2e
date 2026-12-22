use crate::cache::{PrepareOptions, PreparedImage, prepare_image, rebuild_warm_snapshot};
use crate::error::Error;
use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use unkernel_rs::{ExecOptions, RamSnapshot, Vm};

const DEFAULT_EXEC_TIMEOUT_MS: u64 = 60_000;
const REGULAR_FILE_MODE: u32 = 0o644;

/// Argv, optional working directory, optional user override, and `NAME=value` environment entries.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Command {
    pub args: Vec<String>,
    pub working_dir: Option<String>,
    pub env: Vec<String>,
    pub user: Option<String>,
    pub stdin: Option<Vec<u8>>,
    pub timeout_ms: Option<u64>,
}

impl Command {
    #[must_use]
    pub fn new(args: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            args: args.into_iter().map(Into::into).collect(),
            ..Self::default()
        }
    }

    /// Validate argv, working directory, user, and environment entries before execution.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] for an empty executable, NUL input, or malformed env entry.
    pub fn validate(&self) -> Result<(), Error> {
        if self.args.first().is_none_or(String::is_empty) {
            return Err(Error::InvalidInput(
                "command requires a nonempty executable".into(),
            ));
        }
        if let Some(dir) = &self.working_dir
            && dir.is_empty()
        {
            return Err(Error::InvalidInput("working_dir must not be empty".into()));
        }
        if let Some(user) = &self.user
            && user.is_empty()
        {
            return Err(Error::InvalidInput("user must not be empty".into()));
        }
        for value in self
            .args
            .iter()
            .chain(self.working_dir.iter())
            .chain(self.user.iter())
            .chain(self.env.iter())
        {
            validate_nul_free(value)?;
        }
        for entry in &self.env {
            parse_env_entry(entry)?;
        }
        Ok(())
    }
}

/// Successful guest command execution, including nonzero application exit codes.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CommandResult {
    pub exit_code: i32,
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

/// Reusable `unkernel-rs` runtime backed by a cached NixOS EROFS image and live `.ukram` snapshot.
///
/// Each call to [`UnkernelRuntime::clone_vm`] restores a fresh, isolated Linux VM from the
/// in-memory [`RamSnapshot`] in tens of milliseconds without cold-booting Linux.
pub struct UnkernelRuntime {
    prepared: PreparedImage,
    snapshot: Arc<RamSnapshot>,
    default_user: String,
    default_home: String,
    pool: Mutex<Vec<Vm>>,
}

impl UnkernelRuntime {
    /// Prepare (or reuse cached) EROFS and `.ukram` artifacts and load the RAM snapshot into memory.
    ///
    /// # Errors
    /// Returns an error if preparation or `.ukram` loading fails.
    pub fn prepare(opts: &PrepareOptions) -> Result<Self, Error> {
        let mut prepared = prepare_image(opts)?;
        let cfg = opts.vm_config(&prepared.erofs_path);
        let snapshot = match RamSnapshot::load_with_config(&prepared.snapshot_path, &cfg) {
            Ok(snap) => snap,
            Err(_) if prepared.snapshot_cache_hit => {
                rebuild_warm_snapshot(opts, &prepared)?;
                prepared.snapshot_cache_hit = false;
                RamSnapshot::load_with_config(&prepared.snapshot_path, &cfg).map_err(|err| {
                    Error::Vm(format!("failed to load rebuilt .ukram snapshot: {err:#}"))
                })?
            }
            Err(err) => {
                return Err(Error::Vm(format!(
                    "failed to load .ukram snapshot: {err:#}"
                )));
            }
        };
        Ok(Self {
            prepared,
            snapshot: Arc::new(snapshot),
            default_user: opts.default_user.clone(),
            default_home: opts.default_home.clone(),
            pool: Mutex::new(Vec::new()),
        })
    }

    #[must_use]
    pub fn prepared(&self) -> &PreparedImage {
        &self.prepared
    }

    #[must_use]
    pub fn default_user(&self) -> &str {
        &self.default_user
    }

    #[must_use]
    pub fn default_home(&self) -> &str {
        &self.default_home
    }

    /// Pre-warm `count` cloned VMs from the live RAM snapshot for instant acquisition.
    ///
    /// # Errors
    /// Returns [`Error::Vm`] if restoring a clone fails.
    pub fn prewarm(&self, count: usize) -> Result<(), Error> {
        for _ in 0..count {
            let vm = self
                .snapshot
                .restore(None, None)
                .map_err(|err| Error::Vm(format!("RAM snapshot restore failed: {err:#}")))?;
            if let Ok(mut pool) = self.pool.lock() {
                pool.push(vm);
            } else {
                vm.shutdown();
                return Err(Error::Vm("VM pool lock poisoned".into()));
            }
        }
        Ok(())
    }

    /// Acquire a fresh, isolated VM cloned from the live RAM snapshot.
    ///
    /// Returns the cloned [`Vm`] and the restore duration in milliseconds.
    ///
    /// # Errors
    /// Returns [`Error::Vm`] if restoring from the snapshot fails.
    pub fn clone_vm(&self) -> Result<(Vm, u64), Error> {
        let start = Instant::now();
        if let Ok(mut pool) = self.pool.lock()
            && let Some(vm) = pool.pop()
        {
            let elapsed = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            return Ok((vm, elapsed));
        }
        let vm = self
            .snapshot
            .restore(None, None)
            .map_err(|err| Error::Vm(format!("RAM snapshot restore failed: {err:#}")))?;
        let elapsed = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
        Ok((vm, elapsed))
    }

    /// Run a callback inside a freshly cloned, isolated guest VM and shut it down on scope exit.
    ///
    /// # Errors
    /// Returns any infrastructure error from cloning or the caller's error.
    pub fn with_environment<T, E, F>(&self, action: F) -> Result<T, ScopeError<E>>
    where
        F: FnOnce(&UnkernelEnvironment) -> Result<T, E>,
    {
        let (vm, _restore_ms) = self.clone_vm().map_err(ScopeError::Infrastructure)?;
        let env = UnkernelEnvironment {
            vm,
            default_user: self.default_user.clone(),
            default_home: self.default_home.clone(),
        };
        let outcome = action(&env);
        env.vm.shutdown();
        outcome.map_err(ScopeError::Callback)
    }

    /// Shut down any pre-warmed VMs still sitting in the pool.
    pub fn shutdown_pool(&self) {
        if let Ok(mut pool) = self.pool.lock() {
            for vm in pool.drain(..) {
                vm.shutdown();
            }
        }
    }
}

impl Drop for UnkernelRuntime {
    fn drop(&mut self) {
        self.shutdown_pool();
    }
}

/// Scoped lifecycle error separating infrastructure errors from callback errors.
#[derive(Debug)]
pub enum ScopeError<E> {
    Infrastructure(Error),
    Callback(E),
}

/// Case-scoped operations on one freshly cloned `unkernel-rs` guest VM.
pub struct UnkernelEnvironment {
    vm: Vm,
    default_user: String,
    default_home: String,
}

impl UnkernelEnvironment {
    /// Execute argv inside the guest without an implicit shell.
    ///
    /// Defaults to the configured non-root user (`user`) and home directory (`/home/user`).
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] for invalid argv/env or [`Error::Execution`] on transport
    /// failure, timeout, or termination by signal.
    pub fn run(&self, command: &Command) -> Result<CommandResult, Error> {
        command.validate()?;
        let mut env_map = BTreeMap::new();
        let target_user = command
            .user
            .as_deref()
            .unwrap_or(self.default_user.as_str());
        if target_user == self.default_user {
            env_map.insert("HOME".to_string(), self.default_home.clone());
        }
        for entry in &command.env {
            let (key, val) = parse_env_entry(entry)?;
            env_map.insert(key.to_string(), val.to_string());
        }

        let program = command
            .args
            .first()
            .cloned()
            .ok_or_else(|| Error::InvalidInput("empty executable".into()))?;
        let args = command.args[1..].to_vec();
        let exec_opts = ExecOptions {
            program,
            args,
            cwd: Some(
                command
                    .working_dir
                    .clone()
                    .unwrap_or_else(|| self.default_home.clone()),
            ),
            user: Some(
                command
                    .user
                    .clone()
                    .unwrap_or_else(|| self.default_user.clone()),
            ),
            env: env_map,
            stdin: command.stdin.clone(),
            timeout_ms: Some(command.timeout_ms.unwrap_or(DEFAULT_EXEC_TIMEOUT_MS)),
            max_buffer_bytes: Some(64 << 20),
        };

        let result = self.vm.exec(&exec_opts).map_err(|err| Error::Execution {
            message: format!("{err:#}"),
            stdout: Vec::new(),
            stderr: Vec::new(),
        })?;

        if let Some(exit_code) = result.exit_code {
            Ok(CommandResult {
                exit_code,
                stdout: result.stdout,
                stderr: result.stderr,
            })
        } else {
            Err(Error::Execution {
                message: format!("guest process ended by signal {:?}", result.signal),
                stdout: result.stdout,
                stderr: result.stderr,
            })
        }
    }

    /// Copy exact bytes into a regular file with mode `0644`. The parent directory must exist.
    ///
    /// # Errors
    /// Returns an error if the path is invalid, the parent directory is missing, or transfer fails.
    pub fn write_file(&self, path: &str, bytes: &[u8]) -> Result<(), Error> {
        self.write_file_mode(path, bytes, REGULAR_FILE_MODE)
    }

    /// Copy exact bytes into a regular file with an explicit mode.
    ///
    /// # Errors
    /// Returns an error if the path is invalid, the parent directory is missing, or transfer fails.
    pub fn write_file_mode(&self, path: &str, bytes: &[u8], mode: u32) -> Result<(), Error> {
        let (directory, name) = split_file_path(path)?;
        if !self.probe("-d", &directory)? {
            return Err(Error::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("parent directory does not exist: {path}"),
            )));
        }
        let archive = build_single_file_tar(&name, bytes, mode)?;
        let mut cmd = Command::new([
            "tar",
            "-x",
            "-p",
            "--no-same-owner",
            "-f",
            "-",
            "-C",
            &directory,
        ]);
        cmd.stdin = Some(archive);
        let result = self.run(&cmd)?;
        if result.exit_code != 0 {
            return Err(Error::Execution {
                message: format!(
                    "guest file write failed: {}",
                    String::from_utf8_lossy(&result.stderr)
                ),
                stdout: result.stdout,
                stderr: result.stderr,
            });
        }
        Ok(())
    }

    /// Read exact bytes of a regular file. Rejects symlinks, directories, FIFOs, and missing paths.
    ///
    /// # Errors
    /// Returns an error if the path is invalid, missing, not a regular file, or transfer fails.
    pub fn read_file(&self, path: &str) -> Result<Vec<u8>, Error> {
        let (directory, name) = split_file_path(path)?;
        let cmd = Command::new([
            "tar",
            "-c",
            "--no-recursion",
            "-f",
            "-",
            "-C",
            &directory,
            "--",
            &name,
        ]);
        let result = self.run(&cmd)?;
        if result.exit_code != 0 {
            return Err(Error::Execution {
                message: format!(
                    "guest file read failed: {}",
                    String::from_utf8_lossy(&result.stderr)
                ),
                stdout: result.stdout,
                stderr: result.stderr,
            });
        }
        extract_single_regular_file(&result.stdout)
    }

    /// Observe the physical path kind without following symbolic links.
    ///
    /// # Errors
    /// Returns an error if the path is invalid or a probe fails unexpectedly.
    pub fn path_kind(&self, path: &str) -> Result<PathKind, Error> {
        validate_path(path)?;
        for (flag, kind) in [
            ("-L", PathKind::Symlink),
            ("-f", PathKind::RegularFile),
            ("-d", PathKind::Directory),
            ("-e", PathKind::Other),
        ] {
            if self.probe(flag, path)? {
                return Ok(kind);
            }
        }
        Ok(PathKind::Missing)
    }

    /// Read a symbolic link's literal target bytes without following or normalizing it.
    ///
    /// # Errors
    /// Returns an error if the path is invalid, not a symbolic link, or `readlink` fails.
    pub fn read_symlink(&self, path: &str) -> Result<Vec<u8>, Error> {
        validate_path(path)?;
        let result = self.run(&Command::new(["readlink", "--", path]))?;
        if result.exit_code != 0
            || !result.stderr.is_empty()
            || result.stdout.last() != Some(&b'\n')
        {
            return Err(Error::Execution {
                message: format!("readlink failed with exit {}", result.exit_code),
                stdout: result.stdout,
                stderr: result.stderr,
            });
        }
        let mut target = result.stdout;
        target.pop();
        Ok(target)
    }

    fn probe(&self, flag: &str, path: &str) -> Result<bool, Error> {
        validate_path(path)?;
        let result = self.run(&Command::new(["test", flag, path]))?;
        match result.exit_code {
            0 => Ok(true),
            1 => Ok(false),
            code => Err(Error::Execution {
                message: format!("path probe failed with exit {code}"),
                stdout: result.stdout,
                stderr: result.stderr,
            }),
        }
    }
}

pub(crate) fn validate_nul_free(value: &str) -> Result<(), Error> {
    if value.contains('\0') {
        Err(Error::InvalidInput("NUL byte not allowed".into()))
    } else {
        Ok(())
    }
}

pub(crate) fn validate_path(path: &str) -> Result<(), Error> {
    validate_nul_free(path)?;
    if path.is_empty() {
        Err(Error::InvalidInput("path must not be empty".into()))
    } else {
        Ok(())
    }
}

pub(crate) fn parse_env_entry(entry: &str) -> Result<(&str, &str), Error> {
    entry
        .split_once('=')
        .filter(|(key, _)| !key.is_empty())
        .ok_or_else(|| Error::InvalidInput("environment entry must use NAME=value".into()))
}

pub(crate) fn split_file_path(path: &str) -> Result<(String, String), Error> {
    validate_path(path)?;
    if path.ends_with('/') {
        return Err(Error::InvalidInput("expected a file path".into()));
    }
    let p = Path::new(path);
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty() && n != "." && n != "..")
        .ok_or_else(|| Error::InvalidInput("expected a file path".into()))?;
    let directory = p
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map_or_else(|| ".".to_string(), |d| d.to_string_lossy().into_owned());
    Ok((directory, name))
}

fn build_single_file_tar(name: &str, bytes: &[u8], mode: u32) -> Result<Vec<u8>, Error> {
    let mut builder = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_size(bytes.len() as u64);
    header.set_mode(mode);
    header.set_entry_type(tar::EntryType::Regular);
    header.set_cksum();
    builder.append_data(&mut header, Path::new(name), bytes)?;
    Ok(builder.into_inner()?)
}

fn extract_single_regular_file(archive_bytes: &[u8]) -> Result<Vec<u8>, Error> {
    let mut archive = tar::Archive::new(archive_bytes);
    let mut found: Option<Vec<u8>> = None;
    for entry_res in archive.entries()? {
        let mut entry = entry_res?;
        if entry.header().entry_type() != tar::EntryType::Regular || found.is_some() {
            return Err(Error::Protocol("expected one regular file".into()));
        }
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf)?;
        found = Some(buf);
    }
    found.ok_or_else(|| Error::Protocol("expected one regular file".into()))
}
