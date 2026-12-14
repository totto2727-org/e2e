use crate::error::Error;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use unkernel_rs::cache::DEFAULT_UNKERNEL_VERSION;
use unkernel_rs::{ExecOptions, Vm, VmConfig};

const CACHE_SCHEMA_VERSION: &str = "caseyard-unkernel-v1";
const READINESS_TIMEOUT_MS: u64 = 15_000;

/// Default pinned public `unkernel-nixos` flake reference (`v0.2.1`).
pub const DEFAULT_FLAKE_REF: &str =
    "github:totto2727-org/unkernel-nixos/a42037596628c8487d413bf12d46b7b68cbb2034";

/// Default `unkernel-nixos` package attribute (`kw-init` slim variant with `user`, `sudo`, and `nix`).
pub const DEFAULT_FLAKE_ATTR: &str = "nixos-kw-init-slim";

/// Source of the guest NixOS EROFS image.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ImageSource {
    /// Build from a remote or pinned Nix flake reference (e.g. `github:totto2727-org/unkernel-nixos/<rev>`).
    FlakeRef { flake_ref: String, attr: String },
    /// Build from a local Nix flake directory and output attribute.
    Flake { dir: PathBuf, attr: String },
    /// Use a prebuilt local `.erofs` image directly.
    DistroFile(PathBuf),
}

/// Configuration for preparing a cached EROFS image and live RAM snapshot (`.ukram`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrepareOptions {
    pub source: ImageSource,
    pub cache_dir: PathBuf,
    pub memory_mib: u32,
    pub cpus: u32,
    pub default_user: String,
    pub default_home: String,
    pub offline: bool,
    pub unkernel_cache_dir: Option<PathBuf>,
}

impl PrepareOptions {
    /// Use the default pinned `totto2727-org/unkernel-nixos` (`nixos-kw-init-slim`) image.
    #[must_use]
    pub fn default_nixos() -> Self {
        Self::from_flake_ref(DEFAULT_FLAKE_REF, DEFAULT_FLAKE_ATTR)
    }

    #[must_use]
    pub fn from_flake_ref(flake_ref: impl Into<String>, attr: impl Into<String>) -> Self {
        Self {
            source: ImageSource::FlakeRef {
                flake_ref: flake_ref.into(),
                attr: attr.into(),
            },
            cache_dir: default_cache_dir(),
            memory_mib: 128,
            cpus: 1,
            default_user: "user".to_string(),
            default_home: "/home/user".to_string(),
            offline: false,
            unkernel_cache_dir: None,
        }
    }

    #[must_use]
    pub fn from_flake(dir: impl Into<PathBuf>, attr: impl Into<String>) -> Self {
        Self {
            source: ImageSource::Flake {
                dir: dir.into(),
                attr: attr.into(),
            },
            cache_dir: default_cache_dir(),
            memory_mib: 128,
            cpus: 1,
            default_user: "user".to_string(),
            default_home: "/home/user".to_string(),
            offline: false,
            unkernel_cache_dir: None,
        }
    }

    #[must_use]
    pub fn from_distro_file(path: impl Into<PathBuf>) -> Self {
        Self {
            source: ImageSource::DistroFile(path.into()),
            cache_dir: default_cache_dir(),
            memory_mib: 128,
            cpus: 1,
            default_user: "user".to_string(),
            default_home: "/home/user".to_string(),
            offline: false,
            unkernel_cache_dir: None,
        }
    }

    /// Validate options before accessing the filesystem or launching processes.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if any parameter is empty, contains NUL, or is out of range.
    pub fn validate(&self) -> Result<(), Error> {
        if !(48..=2048).contains(&self.memory_mib) {
            return Err(Error::InvalidInput(format!(
                "memory_mib must be in 48..=2048, got {}",
                self.memory_mib
            )));
        }
        if !(1..=16).contains(&self.cpus) {
            return Err(Error::InvalidInput(format!(
                "cpus must be in 1..=16, got {}",
                self.cpus
            )));
        }
        validate_nonempty_str(&self.default_user, "default_user")?;
        validate_nonempty_str(&self.default_home, "default_home")?;
        match &self.source {
            ImageSource::FlakeRef { flake_ref, attr } => {
                validate_nonempty_str(flake_ref, "flake ref")?;
                validate_nonempty_str(attr, "flake attr")?;
            }
            ImageSource::Flake { dir, attr } => {
                if dir.as_os_str().is_empty() {
                    return Err(Error::InvalidInput("flake dir must not be empty".into()));
                }
                validate_nonempty_str(attr, "flake attr")?;
            }
            ImageSource::DistroFile(path) => {
                if path.as_os_str().is_empty() {
                    return Err(Error::InvalidInput("distro file must not be empty".into()));
                }
            }
        }
        Ok(())
    }

    #[must_use]
    pub fn vm_config(&self, erofs_path: &Path) -> VmConfig {
        VmConfig {
            memory_mib: self.memory_mib,
            cpus: self.cpus,
            distro: None,
            distro_file: Some(erofs_path.to_path_buf()),
            cache_dir: self.unkernel_cache_dir.clone(),
            offline: self.offline,
            ..VmConfig::default()
        }
    }
}

/// Resolved, cached EROFS image and live RAM snapshot paths.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedImage {
    pub erofs_hash: String,
    pub snapshot_hash: String,
    pub erofs_path: PathBuf,
    pub snapshot_path: PathBuf,
    pub erofs_cache_hit: bool,
    pub snapshot_cache_hit: bool,
}

/// Resolve the default Caseyard `unkernel-rs` cache directory.
#[must_use]
pub fn default_cache_dir() -> PathBuf {
    if let Ok(path) = std::env::var("CASEYARD_UNKERNEL_CACHE_DIR")
        && !path.is_empty()
    {
        return PathBuf::from(path);
    }
    if let Ok(xdg) = std::env::var("XDG_CACHE_HOME")
        && !xdg.is_empty()
    {
        return PathBuf::from(xdg).join("caseyard-unkernel");
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        return PathBuf::from(home).join(".cache").join("caseyard-unkernel");
    }
    std::env::temp_dir().join("caseyard-unkernel")
}

/// Compute a deterministic SHA-256 hash for a remote/pinned Nix flake reference and attribute.
///
/// Note: Callers should pin `flake_ref` to an immutable revision (such as a 40-character commit SHA,
/// matching `DEFAULT_FLAKE_REF`) so cache entries invalidate deterministically when upstream changes.
#[must_use]
pub fn hash_flake_ref(flake_ref: &str, attr: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(CACHE_SCHEMA_VERSION.as_bytes());
    hasher.update(b"\0flake-ref\0");
    hasher.update(std::env::consts::ARCH.as_bytes());
    hasher.update(b"-");
    hasher.update(std::env::consts::OS.as_bytes());
    hasher.update(b"\0");
    hasher.update(flake_ref.as_bytes());
    hasher.update(b"\0");
    hasher.update(attr.as_bytes());
    hex_encode(&hasher.finalize())
}

/// Compute a deterministic SHA-256 hash of a Nix flake directory (`flake.nix`, `flake.lock`,
/// and all regular input files) plus the selected flake attribute and host platform.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `flake.nix` is missing, or [`Error::Io`] on read failures.
pub fn hash_flake_inputs(dir: &Path, attr: &str) -> Result<String, Error> {
    if !dir.join("flake.nix").is_file() {
        return Err(Error::InvalidInput(format!(
            "flake.nix not found in {}",
            dir.display()
        )));
    }

    let mut files = Vec::new();
    collect_flake_files(dir, dir, &mut files)?;
    files.sort();

    let mut hasher = Sha256::new();
    hasher.update(CACHE_SCHEMA_VERSION.as_bytes());
    hasher.update(b"\0flake\0");
    hasher.update(std::env::consts::ARCH.as_bytes());
    hasher.update(b"-");
    hasher.update(std::env::consts::OS.as_bytes());
    hasher.update(b"\0");
    hasher.update(attr.as_bytes());
    hasher.update(b"\0");

    for rel in files {
        let full = dir.join(&rel);
        let rel_str = rel.to_string_lossy();
        hasher.update(rel_str.as_bytes());
        hasher.update(b"\0");
        let meta = fs::symlink_metadata(&full)?;
        if meta.file_type().is_symlink() {
            hasher.update(b"symlink\0");
            let target = fs::read_link(&full)?;
            hasher.update(target.as_os_str().as_encoded_bytes());
            hasher.update(b"\0");
        } else {
            hasher.update(b"file\0");
            hasher.update(if is_executable(&meta) { b"1\0" } else { b"0\0" });
            let file_hash = hash_file(&full)?;
            hasher.update(file_hash.as_bytes());
            hasher.update(b"\0");
        }
    }

    Ok(hex_encode(&hasher.finalize()))
}

/// Compute a deterministic SHA-256 hash of a file's contents.
///
/// # Errors
/// Returns [`Error::Io`] if the file cannot be opened or read.
pub fn hash_file(path: &Path) -> Result<String, Error> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

/// Compute a deterministic SHA-256 cache key for the live RAM snapshot (`.ukram`).
#[must_use]
pub fn hash_snapshot_key(erofs_hash: &str, opts: &PrepareOptions) -> String {
    let mut hasher = Sha256::new();
    hasher.update(CACHE_SCHEMA_VERSION.as_bytes());
    hasher.update(b"\0snapshot\0");
    hasher.update(erofs_hash.as_bytes());
    hasher.update(b"\0");
    hasher.update(DEFAULT_UNKERNEL_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(opts.memory_mib.to_le_bytes());
    hasher.update(opts.cpus.to_le_bytes());
    hasher.update(opts.default_user.as_bytes());
    hasher.update(b"\0");
    hasher.update(opts.default_home.as_bytes());
    hasher.update(b"\0");
    hasher.update(std::env::consts::ARCH.as_bytes());
    hasher.update(b"-");
    hasher.update(std::env::consts::OS.as_bytes());
    hex_encode(&hasher.finalize())
}

/// Prepare (or reuse from cache) both the NixOS EROFS image and the warmed-up `.ukram`
/// live RAM snapshot.
///
/// # Errors
/// Returns an error if validation, Nix build, warmup boot, or snapshot persistence fails.
pub fn prepare_image(opts: &PrepareOptions) -> Result<PreparedImage, Error> {
    opts.validate()?;

    let (erofs_hash, erofs_path, erofs_cache_hit) = match &opts.source {
        ImageSource::FlakeRef { flake_ref, attr } => {
            let hash = hash_flake_ref(flake_ref, attr);
            let cached_path = opts
                .cache_dir
                .join("images")
                .join(&hash)
                .join("nixos.erofs");
            if cached_path.is_file() {
                (hash, cached_path, true)
            } else {
                let _lock = acquire_lock(&opts.cache_dir, &format!("erofs-{hash}"))?;
                if cached_path.is_file() {
                    (hash, cached_path, true)
                } else {
                    let installable = format!("{flake_ref}#{attr}");
                    build_installable_erofs(&installable, &cached_path, opts.offline)?;
                    (hash, cached_path, false)
                }
            }
        }
        ImageSource::Flake { dir, attr } => {
            let hash = hash_flake_inputs(dir, attr)?;
            let cached_path = opts
                .cache_dir
                .join("images")
                .join(&hash)
                .join("nixos.erofs");
            if cached_path.is_file() {
                (hash, cached_path, true)
            } else {
                let _lock = acquire_lock(&opts.cache_dir, &format!("erofs-{hash}"))?;
                if cached_path.is_file() {
                    (hash, cached_path, true)
                } else {
                    build_flake_erofs(dir, attr, &cached_path, opts.offline)?;
                    (hash, cached_path, false)
                }
            }
        }
        ImageSource::DistroFile(path) => {
            if !path.is_file() {
                return Err(Error::InvalidInput(format!(
                    "distro file does not exist: {}",
                    path.display()
                )));
            }
            let hash = hash_file(path)?;
            (hash, path.clone(), true)
        }
    };

    let snapshot_hash = hash_snapshot_key(&erofs_hash, opts);
    let snapshot_path = opts
        .cache_dir
        .join("snapshots")
        .join(&snapshot_hash)
        .join("warm.ukram");

    let snapshot_cache_hit = if snapshot_path.is_file() {
        true
    } else {
        let _lock = acquire_lock(&opts.cache_dir, &format!("snap-{snapshot_hash}"))?;
        if snapshot_path.is_file() {
            true
        } else {
            build_warm_snapshot(&erofs_path, &snapshot_path, opts)?;
            false
        }
    };

    Ok(PreparedImage {
        erofs_hash,
        snapshot_hash,
        erofs_path,
        snapshot_path,
        erofs_cache_hit,
        snapshot_cache_hit,
    })
}

/// Rebuild a corrupt cached `.ukram` snapshot under the snapshot lock.
///
/// # Errors
/// Returns an error if locking, warmup boot, or snapshot persistence fails.
pub fn rebuild_warm_snapshot(opts: &PrepareOptions, prepared: &PreparedImage) -> Result<(), Error> {
    let _lock = acquire_lock(&opts.cache_dir, &format!("snap-{}", prepared.snapshot_hash))?;
    let _ = fs::remove_file(&prepared.snapshot_path);
    build_warm_snapshot(&prepared.erofs_path, &prepared.snapshot_path, opts)
}

fn build_flake_erofs(
    dir: &Path,
    attr: &str,
    target_path: &Path,
    offline: bool,
) -> Result<(), Error> {
    let canonical = fs::canonicalize(dir)?;
    let installable = format!("path:{}#{attr}", canonical.display());
    build_installable_erofs(&installable, target_path, offline)
}

fn build_installable_erofs(
    installable: &str,
    target_path: &Path,
    offline: bool,
) -> Result<(), Error> {
    let mut cmd = Command::new("nix");
    cmd.args([
        "build",
        "--no-link",
        "--no-update-lock-file",
        "--print-out-paths",
    ]);
    if offline {
        cmd.arg("--offline");
    }
    cmd.arg("--").arg(installable);
    let output = cmd
        .output()
        .map_err(|err| Error::NixBuild(format!("failed to invoke nix build: {err}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(Error::NixBuild(format!(
            "nix build {installable} exited with {}: {}",
            output.status,
            stderr.trim()
        )));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let out_dir = stdout
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| PathBuf::from(line.trim()))
        .ok_or_else(|| Error::NixBuild("nix build returned no output path".into()))?;

    let built_erofs = if out_dir.is_file() {
        out_dir
    } else {
        out_dir.join("nixos.erofs")
    };
    if !built_erofs.is_file() {
        return Err(Error::NixBuild(format!(
            "expected EROFS image at {}",
            built_erofs.display()
        )));
    }

    atomic_copy_file(&built_erofs, target_path)?;
    Ok(())
}

fn build_warm_snapshot(
    erofs_path: &Path,
    snapshot_path: &Path,
    opts: &PrepareOptions,
) -> Result<(), Error> {
    let cfg = opts.vm_config(erofs_path);
    let vm = Vm::boot(cfg).map_err(|err| Error::Vm(format!("warmup boot failed: {err:#}")))?;

    let mut env = BTreeMap::new();
    env.insert("HOME".to_string(), opts.default_home.clone());
    let ready_opts = ExecOptions {
        program: "id".to_string(),
        args: vec!["-u".to_string()],
        cwd: Some(opts.default_home.clone()),
        user: Some(opts.default_user.clone()),
        env,
        stdin: None,
        timeout_ms: Some(READINESS_TIMEOUT_MS),
        max_buffer_bytes: Some(1024 * 1024),
    };

    let ready = vm.exec(&ready_opts);
    match ready {
        Ok(res) if res.exit_code == Some(0) => {}
        Ok(res) => {
            vm.shutdown();
            return Err(Error::Vm(format!(
                "warmup readiness failed (exit {:?}): {}",
                res.exit_code,
                res.stderr_lossy()
            )));
        }
        Err(err) => {
            vm.shutdown();
            return Err(Error::Vm(format!("warmup readiness exec failed: {err:#}")));
        }
    }

    let ram = match vm.ram_snapshot() {
        Ok(snap) => snap,
        Err(err) => {
            vm.shutdown();
            return Err(Error::Vm(format!(
                "live RAM snapshot capture failed: {err:#}"
            )));
        }
    };
    vm.shutdown();

    let Some(parent) = snapshot_path.parent() else {
        return Err(Error::InvalidInput(format!(
            "invalid snapshot path: {}",
            snapshot_path.display()
        )));
    };
    fs::create_dir_all(parent)?;
    let tmp_path = temp_sibling_path(snapshot_path);
    if let Err(err) = ram.save(&tmp_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(Error::Vm(format!(
            "failed to save .ukram snapshot: {err:#}"
        )));
    }
    if let Ok(file) = File::open(&tmp_path) {
        let _ = file.sync_all();
    }
    if let Err(err) = fs::rename(&tmp_path, snapshot_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(Error::Io(err));
    }
    Ok(())
}

fn atomic_copy_file(src: &Path, dst: &Path) -> Result<(), Error> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = temp_sibling_path(dst);
    if let Err(err) = fs::copy(src, &tmp) {
        let _ = fs::remove_file(&tmp);
        return Err(Error::Io(err));
    }
    if let Ok(file) = File::open(&tmp) {
        let _ = file.sync_all();
    }
    if let Err(err) = fs::rename(&tmp, dst) {
        let _ = fs::remove_file(&tmp);
        return Err(Error::Io(err));
    }
    Ok(())
}

fn temp_sibling_path(target: &Path) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let pid = std::process::id();
    let name = target
        .file_name()
        .map_or_else(|| "tmp".to_string(), |n| n.to_string_lossy().into_owned());
    target.with_file_name(format!(".{name}.{pid}.{nanos}.tmp"))
}

struct LockGuard(File);

impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

fn acquire_lock(cache_dir: &Path, key: &str) -> Result<LockGuard, Error> {
    let lock_dir = cache_dir.join("locks");
    fs::create_dir_all(&lock_dir)?;
    let lock_path = lock_dir.join(format!("{key}.lock"));
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(lock_path)?;
    file.lock()?;
    Ok(LockGuard(file))
}

fn collect_flake_files(root: &Path, current: &Path, out: &mut Vec<PathBuf>) -> Result<(), Error> {
    for entry in fs::read_dir(current)? {
        let entry = entry?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if should_skip_entry(&name_str) {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if meta.is_dir() {
            collect_flake_files(root, &path, out)?;
        } else if meta.is_file() || meta.file_type().is_symlink() {
            let rel = path
                .strip_prefix(root)
                .map_err(|err| Error::InvalidInput(err.to_string()))?;
            out.push(rel.to_path_buf());
        }
    }
    Ok(())
}

fn should_skip_entry(name: &str) -> bool {
    name == ".git" || name == "result" || name.starts_with("result-")
}

#[cfg(unix)]
fn is_executable(meta: &fs::Metadata) -> bool {
    (meta.permissions().mode() & 0o111) != 0
}

#[cfg(not(unix))]
fn is_executable(_meta: &fs::Metadata) -> bool {
    false
}

fn validate_nonempty_str(value: &str, name: &str) -> Result<(), Error> {
    if value.is_empty() || value.contains('\0') {
        return Err(Error::InvalidInput(format!(
            "{name} must be a nonempty NUL-free string"
        )));
    }
    Ok(())
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}
