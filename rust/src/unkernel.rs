//! Async NixOS EROFS + `unkernel-rs` backend for Caseyard over the `caseyard-unkernel` NDJSON host.

use crate::{
    CASE_BUDGET, CLEANUP_LOCK_BUDGET, CancelOnDrop, Command, CommandResult, Error,
    ExecutionFailure, PartialOutput, PathKind, ScopeError, bounded, combine_scope,
    environment_entry, file_archive, path_valid, valid,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::FutureExt;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::io::Read as _;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command as TokioCommand};
use tokio::sync::{Mutex, oneshot};
use tokio::time::{Instant, timeout};
use tokio_util::sync::CancellationToken;

/// Default pinned public `unkernel-nixos` flake reference (`v0.2.1`).
pub const DEFAULT_FLAKE_REF: &str =
    "github:totto2727-org/unkernel-nixos/a42037596628c8487d413bf12d46b7b68cbb2034";

/// Default `unkernel-nixos` package attribute (`nixos-kw-init-slim`).
pub const DEFAULT_FLAKE_ATTR: &str = "nixos-kw-init-slim";

/// Configuration for the `unkernel-rs` backend.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnkernelOptions {
    pub flake_ref: Option<String>,
    pub flake_dir: Option<PathBuf>,
    pub flake_attr: String,
    pub distro_file: Option<PathBuf>,
    pub cache_dir: Option<PathBuf>,
    pub unkernel_cache_dir: Option<PathBuf>,
    pub host_binary: PathBuf,
    pub memory_mib: u32,
    pub cpus: u32,
    pub user: String,
    pub home_dir: String,
    pub offline: bool,
}

impl Default for UnkernelOptions {
    fn default() -> Self {
        Self {
            flake_ref: None,
            flake_dir: None,
            flake_attr: DEFAULT_FLAKE_ATTR.to_string(),
            distro_file: None,
            cache_dir: None,
            unkernel_cache_dir: None,
            host_binary: PathBuf::from("caseyard-unkernel"),
            memory_mib: 128,
            cpus: 1,
            user: "user".to_string(),
            home_dir: "/home/user".to_string(),
            offline: false,
        }
    }
}

impl UnkernelOptions {
    /// Validate options before spawning the host binary.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if options are mutually exclusive, empty, out of range, or contain NUL.
    pub fn validate(&self) -> Result<(), Error> {
        let selected = usize::from(self.flake_ref.is_some())
            + usize::from(self.flake_dir.is_some())
            + usize::from(self.distro_file.is_some());
        if selected > 1 {
            return Err(Error::InvalidInput(
                "specify at most one of flake_ref, flake_dir, or distro_file".into(),
            ));
        }
        if !(48..=2048).contains(&self.memory_mib) {
            return Err(Error::InvalidInput(
                "memory_mib must be in 48..=2048".into(),
            ));
        }
        if !(1..=16).contains(&self.cpus) {
            return Err(Error::InvalidInput("cpus must be in 1..=16".into()));
        }
        path_valid(&self.flake_attr)?;
        path_valid(&self.user)?;
        path_valid(&self.home_dir)?;
        if let Some(ref flake_ref) = self.flake_ref {
            path_valid(flake_ref)?;
        }
        if self.host_binary.as_os_str().is_empty() {
            return Err(Error::InvalidInput("host_binary must not be empty".into()));
        }
        Ok(())
    }

    fn common_args(&self) -> Vec<String> {
        let mut args = vec![
            "--mem".to_string(),
            self.memory_mib.to_string(),
            "--cpus".to_string(),
            self.cpus.to_string(),
            "--user".to_string(),
            self.user.clone(),
            "--home".to_string(),
            self.home_dir.clone(),
        ];
        if let Some(ref flake_ref) = self.flake_ref {
            args.extend([
                "--flake-ref".to_string(),
                flake_ref.clone(),
                "--flake-attr".to_string(),
                self.flake_attr.clone(),
            ]);
        } else if let Some(ref flake_dir) = self.flake_dir {
            args.extend([
                "--flake-dir".to_string(),
                flake_dir.to_string_lossy().into_owned(),
                "--flake-attr".to_string(),
                self.flake_attr.clone(),
            ]);
        } else if let Some(ref distro_file) = self.distro_file {
            args.extend([
                "--distro-file".to_string(),
                distro_file.to_string_lossy().into_owned(),
            ]);
        } else {
            args.extend([
                "--flake-ref".to_string(),
                DEFAULT_FLAKE_REF.to_string(),
                "--flake-attr".to_string(),
                self.flake_attr.clone(),
            ]);
        }
        if let Some(ref cache_dir) = self.cache_dir {
            args.extend([
                "--cache-dir".to_string(),
                cache_dir.to_string_lossy().into_owned(),
            ]);
        }
        if let Some(ref unkernel_cache_dir) = self.unkernel_cache_dir {
            args.extend([
                "--unkernel-cache-dir".to_string(),
                unkernel_cache_dir.to_string_lossy().into_owned(),
            ]);
        }
        if self.offline {
            args.push("--offline".to_string());
        }
        args
    }
}

/// Prepared NixOS EROFS and `.ukram` live RAM snapshot metadata.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedUnkernelImage {
    pub erofs_hash: String,
    pub snapshot_hash: String,
    pub erofs_path: PathBuf,
    pub snapshot_path: PathBuf,
    pub erofs_cache_hit: bool,
    pub snapshot_cache_hit: bool,
}

/// Prepare (or reuse from cache) the NixOS EROFS image and warmed-up `.ukram` RAM snapshot.
///
/// # Errors
/// Returns [`Error::InvalidInput`], [`Error::Archive`], or [`Error::Unsupported`] if preparation fails.
pub async fn prepare_image(options: &UnkernelOptions) -> Result<PreparedUnkernelImage, Error> {
    options.validate()?;
    let mut args = vec!["prepare".to_string()];
    args.extend(options.common_args());
    let output = TokioCommand::new(&options.host_binary)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await?;
    if !output.status.success() {
        return Err(Error::Unsupported(format!(
            "caseyard-unkernel prepare failed ({}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .ok_or_else(|| Error::Unsupported("empty output from caseyard-unkernel prepare".into()))?;
    serde_json::from_str(line)
        .map_err(|err| Error::Unsupported(format!("invalid prepare JSON: {err}")))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostResponse {
    id: Option<u64>,
    ok: Option<bool>,
    ready: Option<bool>,
    vm_id: Option<String>,
    exit_code: Option<i32>,
    signal: Option<i32>,
    stdout_base64: Option<String>,
    stderr_base64: Option<String>,
    error: Option<String>,
}

const STDERR_TAIL_LIMIT: usize = 16 * 1024;

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<HostResponse, String>>>>>;

struct UnkernelHost {
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    pending: PendingMap,
    next_id: AtomicU64,
}

fn spawn_stderr_drainer(
    mut stderr: tokio::process::ChildStderr,
) -> (Arc<Mutex<Vec<u8>>>, tokio::task::JoinHandle<()>) {
    let tail = Arc::new(Mutex::new(Vec::<u8>::new()));
    let writer = Arc::clone(&tail);
    let task = tokio::spawn(async move {
        let mut chunk = [0u8; 4096];
        loop {
            match stderr.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut guard = writer.lock().await;
                    if let Some(slice) = chunk.get(..n) {
                        guard.extend_from_slice(slice);
                        if guard.len() > STDERR_TAIL_LIMIT {
                            let excess = guard.len() - STDERR_TAIL_LIMIT;
                            guard.drain(..excess);
                        }
                    }
                }
            }
        }
    });
    (tail, task)
}

fn spawn_stdout_reader(
    stdout: tokio::process::ChildStdout,
    pending_reader: PendingMap,
    stderr_tail_reader: Arc<Mutex<Vec<u8>>>,
    stderr_task: tokio::task::JoinHandle<()>,
    ready_tx: oneshot::Sender<Result<(), String>>,
) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout).lines();
        let mut ready_slot = Some(ready_tx);
        loop {
            match reader.next_line().await {
                Ok(Some(line)) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let parsed: Result<HostResponse, _> = serde_json::from_str(trimmed);
                    match parsed {
                        Ok(resp) => {
                            if resp.ready == Some(true) {
                                if let Some(tx) = ready_slot.take() {
                                    let _ = tx.send(Ok(()));
                                }
                                continue;
                            }
                            if let Some(id) = resp.id
                                && let Some(tx) = pending_reader.lock().await.remove(&id)
                            {
                                let _ = tx.send(Ok(resp));
                            }
                        }
                        Err(err) => {
                            let msg = format!("invalid host JSON: {err}");
                            if let Some(tx) = ready_slot.take() {
                                let _ = tx.send(Err(msg.clone()));
                            }
                            fail_all_pending(&pending_reader, &msg).await;
                            break;
                        }
                    }
                }
                Ok(None) => {
                    let _ = timeout(Duration::from_millis(250), stderr_task).await;
                    let tail = String::from_utf8_lossy(&stderr_tail_reader.lock().await)
                        .trim()
                        .to_string();
                    let msg = if tail.is_empty() {
                        "caseyard-unkernel host exited unexpectedly".to_string()
                    } else {
                        format!("caseyard-unkernel host exited unexpectedly: {tail}")
                    };
                    if let Some(tx) = ready_slot.take() {
                        let _ = tx.send(Err(msg.clone()));
                    }
                    fail_all_pending(&pending_reader, &msg).await;
                    break;
                }
                Err(err) => {
                    let msg = format!("host stdout read error: {err}");
                    if let Some(tx) = ready_slot.take() {
                        let _ = tx.send(Err(msg.clone()));
                    }
                    fail_all_pending(&pending_reader, &msg).await;
                    break;
                }
            }
        }
    });
}

impl UnkernelHost {
    async fn start(options: &UnkernelOptions) -> Result<Arc<Self>, Error> {
        let mut args = vec!["serve".to_string()];
        args.extend(options.common_args());
        let mut child = TokioCommand::new(&options.host_binary)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| Error::Unsupported("missing host stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| Error::Unsupported("missing host stdout".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| Error::Unsupported("missing host stderr".into()))?;
        let (stderr_tail, stderr_task) = spawn_stderr_drainer(stderr);

        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
        spawn_stdout_reader(
            stdout,
            Arc::clone(&pending),
            stderr_tail,
            stderr_task,
            ready_tx,
        );

        match ready_rx.await {
            Ok(Ok(())) => Ok(Arc::new(Self {
                stdin: Mutex::new(stdin),
                child: Mutex::new(child),
                pending,
                next_id: AtomicU64::new(1),
            })),
            Ok(Err(msg)) => {
                let _ = child.kill().await;
                Err(Error::Unsupported(msg))
            }
            Err(_) => {
                let _ = child.kill().await;
                Err(Error::Unsupported(
                    "caseyard-unkernel host closed before ready".into(),
                ))
            }
        }
    }

    async fn request(&self, mut payload: serde_json::Value) -> Result<HostResponse, Error> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("id".to_string(), serde_json::Value::from(id));
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        let mut line = serde_json::to_string(&payload)
            .map_err(|err| Error::Unsupported(format!("encode request: {err}")))?;
        line.push('\n');
        {
            let mut stdin = self.stdin.lock().await;
            if let Err(err) = stdin.write_all(line.as_bytes()).await {
                self.pending.lock().await.remove(&id);
                return Err(Error::Archive(err));
            }
            if let Err(err) = stdin.flush().await {
                self.pending.lock().await.remove(&id);
                return Err(Error::Archive(err));
            }
        }
        match rx.await {
            Ok(Ok(resp)) => {
                if resp.ok == Some(true) {
                    Ok(resp)
                } else {
                    Err(Error::Unsupported(resp.error.unwrap_or_else(|| {
                        "caseyard-unkernel request failed".into()
                    })))
                }
            }
            Ok(Err(msg)) => Err(Error::Unsupported(msg)),
            Err(_) => Err(Error::Unsupported("host response channel dropped".into())),
        }
    }

    async fn shutdown(&self) {
        let _ = timeout(
            Duration::from_secs(5),
            self.request(serde_json::json!({ "op": "shutdown" })),
        )
        .await;
        let _ = self.child.lock().await.kill().await;
    }
}

async fn fail_all_pending(pending: &PendingMap, msg: &str) {
    let mut guard = pending.lock().await;
    for (_, tx) in guard.drain() {
        let _ = tx.send(Err(msg.to_string()));
    }
}

/// Case-scoped operations on one freshly cloned `unkernel-rs` guest VM.
#[derive(Clone)]
pub struct Environment {
    host: Weak<UnkernelHost>,
    vm_id: String,
    pub(crate) deadline: Instant,
    pub(crate) cancel: CancellationToken,
    pub(crate) driver: Arc<tokio::sync::Mutex<Option<String>>>,
}

impl Environment {
    #[cfg(test)]
    pub(crate) fn disconnected() -> Self {
        Self {
            host: Weak::new(),
            vm_id: "native-no-vm".into(),
            deadline: Instant::now() + CASE_BUDGET,
            cancel: CancellationToken::new(),
            driver: Arc::new(tokio::sync::Mutex::new(None)),
        }
    }

    /// Immutable VM identifier for isolation assertions.
    #[must_use]
    pub fn vm_id(&self) -> &str {
        &self.vm_id
    }

    pub(crate) async fn bounded<T>(
        &self,
        future: impl Future<Output = Result<T, Error>>,
    ) -> Result<T, Error> {
        bounded(self.deadline, &self.cancel, future).await
    }

    fn owner(&self) -> Result<Arc<UnkernelHost>, Error> {
        self.host.upgrade().ok_or(Error::Cancelled)
    }

    /// Execute argv without an implicit shell (defaulting to non-root `user` in `/home/user`).
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] or [`Error::Execution`] on transport, signal, timeout, or cancellation failure.
    pub async fn run(&self, command: Command) -> Result<CommandResult, Error> {
        self.exec_internal(command, None).await
    }

    async fn exec_internal(
        &self,
        command: Command,
        stdin: Option<&[u8]>,
    ) -> Result<CommandResult, Error> {
        command.validate()?;
        if let Some(ref wd) = command.working_dir
            && wd.is_empty()
        {
            return Err(Error::InvalidInput("empty working directory".into()));
        }
        let mut env_map = BTreeMap::new();
        for entry in &command.env {
            let (k, v) = environment_entry(entry)?;
            env_map.insert(k.to_string(), v.to_string());
        }
        let mut req = serde_json::json!({
            "op": "exec",
            "vmId": self.vm_id,
            "args": command.args,
            "env": env_map,
            "timeoutMs": 60_000_u64,
        });
        if let Some(obj) = req.as_object_mut() {
            if let Some(wd) = command.working_dir {
                obj.insert("cwd".to_string(), serde_json::Value::from(wd));
            }
            if let Some(bytes) = stdin {
                obj.insert(
                    "stdinBase64".to_string(),
                    serde_json::Value::from(BASE64.encode(bytes)),
                );
            }
        }
        let host = self.owner()?;
        let resp = match self.bounded(host.request(req)).await {
            Ok(resp) => resp,
            Err(error) => {
                return Err(Error::Execution {
                    failure: match error {
                        Error::Deadline => ExecutionFailure::Deadline,
                        Error::Cancelled => ExecutionFailure::Cancelled,
                        Error::Archive(err) => ExecutionFailure::Io(err),
                        other => ExecutionFailure::Protocol(other.to_string()),
                    },
                    output: PartialOutput::default(),
                });
            }
        };
        let stdout = decode_base64_field(resp.stdout_base64.as_deref())?;
        let stderr = decode_base64_field(resp.stderr_base64.as_deref())?;
        if let Some(exit_code) = resp.exit_code {
            Ok(CommandResult {
                exit_code: i64::from(exit_code),
                stdout,
                stderr,
            })
        } else {
            Err(Error::Execution {
                failure: ExecutionFailure::Protocol(format!(
                    "guest process ended by signal {:?}",
                    resp.signal
                )),
                output: PartialOutput { stdout, stderr },
            })
        }
    }

    /// Copy exact bytes into a regular file with mode `0644`. The parent directory must exist.
    ///
    /// # Errors
    /// Returns input, missing parent, archive, or execution errors.
    pub async fn write_file(&self, path: &str, bytes: &[u8]) -> Result<(), Error> {
        self.write_file_mode(path, bytes, 0o644).await
    }

    /// Copy exact bytes into a regular file with an explicit Unix mode.
    ///
    /// # Errors
    /// Returns input, missing parent, archive, or execution errors.
    pub(crate) async fn write_file_mode(
        &self,
        path: &str,
        bytes: &[u8],
        mode: u32,
    ) -> Result<(), Error> {
        let (directory, name) = split_guest_path(path)?;
        if !self.probe("-d", &directory).await? {
            return Err(Error::Archive(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("parent directory does not exist: {path}"),
            )));
        }
        let archive = file_archive(std::ffi::OsStr::new(&name), bytes, mode)?;
        let result = self
            .exec_internal(
                Command::new([
                    "tar",
                    "-x",
                    "-p",
                    "--no-same-owner",
                    "-f",
                    "-",
                    "-C",
                    &directory,
                ]),
                Some(&archive),
            )
            .await?;
        if result.exit_code != 0 {
            return Err(Error::Execution {
                failure: ExecutionFailure::Protocol(format!(
                    "guest file write failed: {}",
                    String::from_utf8_lossy(&result.stderr)
                )),
                output: PartialOutput {
                    stdout: result.stdout,
                    stderr: result.stderr,
                },
            });
        }
        Ok(())
    }

    /// Read exact bytes of a regular file. Rejects symlinks, directories, FIFOs, and missing paths.
    ///
    /// # Errors
    /// Returns input, archive, or execution errors.
    pub async fn read_file(&self, path: &str) -> Result<Vec<u8>, Error> {
        let (directory, name) = split_guest_path(path)?;
        let result = self
            .run(Command::new([
                "tar",
                "-c",
                "--no-recursion",
                "-f",
                "-",
                "-C",
                &directory,
                "--",
                &name,
            ]))
            .await?;
        if result.exit_code != 0 {
            return Err(Error::Execution {
                failure: ExecutionFailure::Protocol(format!(
                    "guest file read failed: {}",
                    String::from_utf8_lossy(&result.stderr)
                )),
                output: PartialOutput {
                    stdout: result.stdout,
                    stderr: result.stderr,
                },
            });
        }
        extract_single_regular_file(&result.stdout)
    }

    async fn probe(&self, flag: &str, path: &str) -> Result<bool, Error> {
        path_valid(path)?;
        let result = self.run(Command::new(["test", flag, path])).await?;
        match result.exit_code {
            0 => Ok(true),
            1 => Ok(false),
            _ => Err(Error::Execution {
                failure: ExecutionFailure::Protocol(format!("path probe failed: {result:?}")),
                output: PartialOutput {
                    stdout: result.stdout,
                    stderr: result.stderr,
                },
            }),
        }
    }

    /// Observe the physical path kind without following symbolic links.
    ///
    /// # Errors
    /// Returns input or execution errors when a probe fails.
    pub async fn path_kind(&self, path: &str) -> Result<PathKind, Error> {
        for (flag, kind) in [
            ("-L", PathKind::Symlink),
            ("-f", PathKind::RegularFile),
            ("-d", PathKind::Directory),
            ("-e", PathKind::Other),
        ] {
            if self.probe(flag, path).await? {
                return Ok(kind);
            }
        }
        Ok(PathKind::Missing)
    }

    /// Read a symbolic link's literal target bytes without following or normalizing it.
    ///
    /// # Errors
    /// Returns input or execution errors for a missing or non-link path.
    pub async fn read_symlink(&self, path: &str) -> Result<Vec<u8>, Error> {
        path_valid(path)?;
        let result = self.run(Command::new(["readlink", "--", path])).await?;
        if result.exit_code != 0
            || !result.stderr.is_empty()
            || result.stdout.last() != Some(&b'\n')
        {
            return Err(Error::Execution {
                failure: ExecutionFailure::Protocol(format!("readlink failed: {result:?}")),
                output: PartialOutput {
                    stdout: result.stdout,
                    stderr: result.stderr,
                },
            });
        }
        let mut target = result.stdout;
        target.pop();
        Ok(target)
    }
}

/// Run an async callback in a freshly cloned `unkernel-rs` NixOS guest VM.
///
/// # Errors
/// Returns typed infrastructure, callback, or cleanup failures.
///
/// # Panics
/// Resumes the original callback panic after explicit VM teardown.
pub async fn with_environment<F, Fut, T, E>(
    options: &UnkernelOptions,
    callback: F,
) -> Result<T, ScopeError<E>>
where
    F: FnOnce(Environment) -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    options.validate().map_err(ScopeError::Infrastructure)?;
    let deadline = Instant::now() + CASE_BUDGET;
    let cancel = CancellationToken::new();
    let _cancel_on_drop = CancelOnDrop(cancel.clone());
    let host = bounded(deadline, &cancel, UnkernelHost::start(options))
        .await
        .map_err(ScopeError::Infrastructure)?;
    let open_resp = bounded(
        deadline,
        &cancel,
        host.request(serde_json::json!({ "op": "open" })),
    )
    .await;
    let vm_id = match open_resp {
        Ok(resp) => {
            if let Some(id) = resp.vm_id {
                id
            } else {
                host.shutdown().await;
                return Err(ScopeError::Infrastructure(Error::Unsupported(
                    "missing vmId in open response".into(),
                )));
            }
        }
        Err(err) => {
            host.shutdown().await;
            return Err(ScopeError::Infrastructure(err));
        }
    };

    let env = Environment {
        host: Arc::downgrade(&host),
        vm_id: vm_id.clone(),
        deadline,
        cancel: cancel.clone(),
        driver: Arc::new(tokio::sync::Mutex::new(None)),
    };
    let outcome = AssertUnwindSafe(async { callback(env).await })
        .catch_unwind()
        .await;
    cancel.cancel();

    let close_res = timeout(
        CLEANUP_LOCK_BUDGET,
        host.request(serde_json::json!({ "op": "close", "vmId": vm_id })),
    )
    .await;
    host.shutdown().await;

    let cleanup_err = match close_res {
        Ok(Ok(_)) => None,
        Ok(Err(cause)) => Some(Error::Cleanup {
            resource: vm_id,
            cause: Box::new(cause),
        }),
        Err(_) => Some(Error::Cleanup {
            resource: vm_id,
            cause: Box::new(Error::Deadline),
        }),
    };

    match outcome {
        Err(payload) => {
            if let Some(error) = cleanup_err {
                eprintln!("caseyard unkernel cleanup failed while unwinding: {error}");
            }
            std::panic::resume_unwind(payload)
        }
        Ok(result) => combine_scope(
            result.map_err(ScopeError::Callback),
            cleanup_err.into_iter().collect(),
        ),
    }
}

fn decode_base64_field(encoded: Option<&str>) -> Result<Vec<u8>, Error> {
    let raw = encoded.ok_or_else(|| Error::Unsupported("missing base64 output field".into()))?;
    BASE64
        .decode(raw.as_bytes())
        .map_err(|err| Error::Unsupported(format!("invalid base64 output: {err}")))
}

fn split_guest_path(path: &str) -> Result<(String, String), Error> {
    valid(path)?;
    if path.is_empty() || path.ends_with('/') {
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

fn extract_single_regular_file(archive_bytes: &[u8]) -> Result<Vec<u8>, Error> {
    let mut archive = tar::Archive::new(archive_bytes);
    let mut found: Option<Vec<u8>> = None;
    for entry_res in archive.entries()? {
        let mut entry = entry_res?;
        if entry.header().entry_type() != tar::EntryType::Regular || found.is_some() {
            return Err(Error::Unsupported("expected one regular file".into()));
        }
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf)?;
        found = Some(buf);
    }
    found.ok_or_else(|| Error::Unsupported("expected one regular file".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_validation_rejects_conflicting_sources_and_bad_bounds() {
        assert!(UnkernelOptions::default().validate().is_ok());

        let conflict = UnkernelOptions {
            flake_ref: Some("github:example/a".into()),
            flake_dir: Some(PathBuf::from("/tmp/a")),
            ..UnkernelOptions::default()
        };
        assert!(conflict.validate().is_err());

        let bad_mem = UnkernelOptions {
            memory_mib: 16,
            ..UnkernelOptions::default()
        };
        assert!(bad_mem.validate().is_err());

        let bad_cpus = UnkernelOptions {
            cpus: 0,
            ..UnkernelOptions::default()
        };
        assert!(bad_cpus.validate().is_err());

        let nul_user = UnkernelOptions {
            user: "u\0ser".into(),
            ..UnkernelOptions::default()
        };
        assert!(nul_user.validate().is_err());
    }

    #[test]
    fn default_options_use_pinned_unkernel_nixos_kw_init_slim() {
        let args = UnkernelOptions::default().common_args();
        assert!(args.contains(&DEFAULT_FLAKE_REF.to_string()));
        assert!(args.contains(&DEFAULT_FLAKE_ATTR.to_string()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mock_host_surfaces_stderr_tail_on_unexpected_exit_and_preserves_signal_output()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = std::env::temp_dir().join(format!(
            "caseyard-rust-unkernel-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir)?;

        // 1. Host that writes stderr and exits immediately before ready.
        let fail_script = dir.join("fail-host.sh");
        std::fs::write(
            &fail_script,
            "#!/bin/sh\necho 'boom-stderr-reason' >&2\nexit 1\n",
        )?;
        std::fs::set_permissions(&fail_script, std::fs::Permissions::from_mode(0o755))?;
        let fail_opts = UnkernelOptions {
            host_binary: fail_script,
            ..UnkernelOptions::default()
        };
        let err = with_environment(&fail_opts, |_env| async { Ok::<(), Error>(()) }).await;
        match err {
            Err(ScopeError::Infrastructure(Error::Unsupported(msg))) => {
                assert!(
                    msg.contains("boom-stderr-reason"),
                    "expected stderr tail in error, got: {msg}"
                );
            }
            other => return Err(format!("unexpected result: {other:?}").into()),
        }

        // 2. Host that returns a signal-terminated exec with partial stdout/stderr.
        let sig_script = dir.join("sig-host.sh");
        std::fs::write(
            &sig_script,
            r#"#!/bin/sh
if [ "$1" = "prepare" ]; then
  echo '{"erofsHash":"e1","snapshotHash":"s1","erofsPath":"/tmp/a.erofs","snapshotPath":"/tmp/a.ukram","erofsCacheHit":true,"snapshotCacheHit":true}'
  exit 0
fi
echo '{"ready":true}'
while IFS= read -r line; do
  case "$line" in
    *'"op":"open"'*) echo '{"id":1,"ok":true,"vmId":"vm-1"}' ;;
    *'"op":"exec"'*) echo '{"id":2,"ok":true,"exitCode":null,"signal":9,"stdoutBase64":"aGVsbG8=","stderrBase64":"ZXJy"}' ;;
    *'"op":"close"'*) echo '{"id":3,"ok":true}' ;;
    *'"op":"shutdown"'*) echo '{"id":4,"ok":true}'; exit 0 ;;
  esac
done
"#,
        )?;
        std::fs::set_permissions(&sig_script, std::fs::Permissions::from_mode(0o755))?;
        let sig_opts = UnkernelOptions {
            host_binary: sig_script,
            ..UnkernelOptions::default()
        };
        let prepared = prepare_image(&sig_opts).await?;
        assert_eq!(prepared.erofs_hash, "e1");
        assert_eq!(prepared.snapshot_hash, "s1");

        let outcome = with_environment(&sig_opts, |env| async move {
            let res = env.run(Command::new(["echo", "hi"])).await;
            match res {
                Err(Error::Execution { output, .. }) => {
                    assert_eq!(output.stdout, b"hello");
                    assert_eq!(output.stderr, b"err");
                    Ok::<(), Error>(())
                }
                other => Err(Error::Unsupported(format!(
                    "expected signal error: {other:?}"
                ))),
            }
        })
        .await;
        let _ = std::fs::remove_dir_all(&dir);
        outcome?;
        Ok(())
    }
}
