use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use caseyard_unkernel::cache::{
    DEFAULT_FLAKE_ATTR, DEFAULT_FLAKE_REF, ImageSource, PrepareOptions, default_cache_dir,
    prepare_image,
};
use caseyard_unkernel::error::Error;
use caseyard_unkernel::protocol::{HostRequest, HostResponse, ReadyMessage};
use caseyard_unkernel::runtime::UnkernelRuntime;
use clap::{Args, Parser, Subcommand};
use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use unkernel_rs::{ExecOptions, Vm};

const DEFAULT_EXEC_TIMEOUT_MS: u64 = 60_000;

#[derive(Parser, Debug)]
#[command(
    name = "caseyard-host-driver-unkernel",
    version,
    about = "Caseyard NixOS EROFS + unkernel-rs RAM-snapshot host"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Args, Debug, Clone)]
struct CommonArgs {
    /// Remote or pinned Nix flake reference (default: pinned totto2727-org/unkernel-nixos v0.2.1)
    #[arg(long)]
    flake_ref: Option<String>,

    /// Local directory containing flake.nix / flake.lock for building the NixOS EROFS image
    #[arg(long)]
    flake_dir: Option<PathBuf>,

    /// Flake package attribute to build (default: "nixos-kw-init-slim")
    #[arg(long, default_value = DEFAULT_FLAKE_ATTR)]
    flake_attr: String,

    /// Prebuilt local .erofs distro image (alternative to --flake-ref / --flake-dir)
    #[arg(long)]
    distro_file: Option<PathBuf>,

    /// Cache directory for built EROFS images and .ukram RAM snapshots
    #[arg(long)]
    cache_dir: Option<PathBuf>,

    /// Override unkernel-rs kernel cache directory
    #[arg(long)]
    unkernel_cache_dir: Option<PathBuf>,

    /// Guest RAM in MiB
    #[arg(long, default_value_t = 128)]
    mem: u32,

    /// Guest virtual CPUs
    #[arg(long, default_value_t = 1)]
    cpus: u32,

    /// Default guest user for commands and file operations
    #[arg(long, default_value = "user")]
    user: String,

    /// Default guest home / working directory
    #[arg(long, default_value = "/home/user")]
    home: String,

    /// Disable network access when fetching unkernel-rs kernel bundle
    #[arg(long)]
    offline: bool,
}

impl CommonArgs {
    fn to_prepare_options(&self) -> Result<PrepareOptions, Error> {
        let source = match (&self.flake_ref, &self.flake_dir, &self.distro_file) {
            (None, None, None) => ImageSource::FlakeRef {
                flake_ref: DEFAULT_FLAKE_REF.to_string(),
                attr: self.flake_attr.clone(),
            },
            (Some(flake_ref), None, None) => ImageSource::FlakeRef {
                flake_ref: flake_ref.clone(),
                attr: self.flake_attr.clone(),
            },
            (None, Some(dir), None) => ImageSource::Flake {
                dir: dir.clone(),
                attr: self.flake_attr.clone(),
            },
            (None, None, Some(file)) => ImageSource::DistroFile(file.clone()),
            _ => {
                return Err(Error::InvalidInput(
                    "specify at most one of --flake-ref, --flake-dir, or --distro-file".into(),
                ));
            }
        };

        Ok(PrepareOptions {
            source,
            cache_dir: self.cache_dir.clone().unwrap_or_else(default_cache_dir),
            memory_mib: self.mem,
            cpus: self.cpus,
            default_user: self.user.clone(),
            default_home: self.home.clone(),
            offline: self.offline,
            unkernel_cache_dir: self.unkernel_cache_dir.clone(),
        })
    }
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Build/cache the NixOS EROFS image and warmed-up .ukram RAM snapshot
    Prepare {
        #[command(flatten)]
        common: CommonArgs,
    },

    /// Start an NDJSON stdio host daemon that clones VMs from the cached .ukram RAM snapshot
    Serve {
        #[command(flatten)]
        common: CommonArgs,

        /// Number of cloned VMs to pre-warm once at startup
        #[arg(long, default_value_t = 0)]
        pool_size: usize,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("caseyard-host-driver-unkernel error: {err}");
            ExitCode::FAILURE
        }
    }
}

fn run(cli: Cli) -> Result<(), Error> {
    match cli.command {
        Commands::Prepare { common } => {
            let opts = common.to_prepare_options()?;
            let prepared = prepare_image(&opts)?;
            let line =
                serde_json::to_string(&prepared).map_err(|err| Error::Protocol(err.to_string()))?;
            let mut stdout = io::stdout().lock();
            writeln!(stdout, "{line}")?;
            stdout.flush()?;
            Ok(())
        }
        Commands::Serve { common, pool_size } => cmd_serve(&common, pool_size),
    }
}

fn cmd_serve(common: &CommonArgs, pool_size: usize) -> Result<(), Error> {
    let opts = common.to_prepare_options()?;
    let runtime = Arc::new(UnkernelRuntime::prepare(&opts)?);
    if pool_size > 0 {
        runtime.prewarm(pool_size)?;
    }

    let out = Arc::new(Mutex::new(io::stdout()));
    let ready = ReadyMessage {
        ready: true,
        prepared: runtime.prepared().clone(),
        default_user: runtime.default_user().to_string(),
        default_home: runtime.default_home().to_string(),
    };
    write_json_line(&out, &ready)?;

    let vms: Arc<Mutex<HashMap<String, Arc<Vm>>>> = Arc::new(Mutex::new(HashMap::new()));
    let next_vm_id = Arc::new(AtomicU64::new(1));
    let mut workers: Vec<std::thread::JoinHandle<()>> = Vec::new();

    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        workers.retain(|handle| !handle.is_finished());

        let req: HostRequest = match serde_json::from_str(trimmed) {
            Ok(req) => req,
            Err(err) => {
                write_json_line(&out, &HostResponse::err(0, format!("invalid JSON: {err}")))?;
                continue;
            }
        };

        match req {
            HostRequest::Open { id } => {
                workers.push(spawn_open(id, &runtime, &vms, &next_vm_id, &out));
            }
            HostRequest::Exec {
                id,
                vm_id,
                args,
                cwd,
                user,
                env,
                stdin_base64,
                timeout_ms,
            } => {
                let vm_opt = vms.lock().ok().and_then(|guard| guard.get(&vm_id).cloned());
                let Some(vm) = vm_opt else {
                    write_json_line(
                        &out,
                        &HostResponse::err(id, format!("unknown vmId: {vm_id}")),
                    )?;
                    continue;
                };
                let default_user = runtime.default_user().to_string();
                let default_home = runtime.default_home().to_string();
                let out_clone = Arc::clone(&out);
                let handle = std::thread::spawn(move || {
                    let resp = handle_exec(
                        id,
                        &vm,
                        &args,
                        cwd,
                        user,
                        env,
                        stdin_base64,
                        timeout_ms,
                        &default_user,
                        &default_home,
                    );
                    let _ = write_json_line(&out_clone, &resp);
                });
                workers.push(handle);
            }
            HostRequest::Close { id, vm_id } => {
                workers.push(spawn_close(id, &vm_id, &vms, &out));
            }
            HostRequest::Shutdown { id } => {
                shutdown_all_vms(&vms);
                runtime.shutdown_pool();
                write_json_line(&out, &HostResponse::ok_empty(id))?;
                break;
            }
        }
    }

    shutdown_all_vms(&vms);
    runtime.shutdown_pool();
    for handle in workers {
        let _ = handle.join();
    }
    Ok(())
}

fn spawn_open(
    id: u64,
    runtime: &Arc<UnkernelRuntime>,
    vms: &Arc<Mutex<HashMap<String, Arc<Vm>>>>,
    next_vm_id: &Arc<AtomicU64>,
    out: &Arc<Mutex<io::Stdout>>,
) -> std::thread::JoinHandle<()> {
    let runtime_clone = Arc::clone(runtime);
    let vms_clone = Arc::clone(vms);
    let next_id_clone = Arc::clone(next_vm_id);
    let out_clone = Arc::clone(out);
    std::thread::spawn(move || {
        let resp = handle_open(id, &runtime_clone, &vms_clone, &next_id_clone);
        let _ = write_json_line(&out_clone, &resp);
    })
}

fn spawn_close(
    id: u64,
    vm_id: &str,
    vms: &Arc<Mutex<HashMap<String, Arc<Vm>>>>,
    out: &Arc<Mutex<io::Stdout>>,
) -> std::thread::JoinHandle<()> {
    let removed = vms.lock().ok().and_then(|mut guard| guard.remove(vm_id));
    let out_clone = Arc::clone(out);
    std::thread::spawn(move || {
        if let Some(vm) = removed {
            vm.shutdown();
        }
        let _ = write_json_line(&out_clone, &HostResponse::ok_empty(id));
    })
}

fn handle_open(
    id: u64,
    runtime: &UnkernelRuntime,
    vms: &Arc<Mutex<HashMap<String, Arc<Vm>>>>,
    next_vm_id: &AtomicU64,
) -> HostResponse {
    match runtime.clone_vm() {
        Ok((vm, restore_ms)) => {
            let vm_id = format!("vm-{}", next_vm_id.fetch_add(1, Ordering::Relaxed));
            if let Ok(mut guard) = vms.lock() {
                guard.insert(vm_id.clone(), Arc::new(vm));
                HostResponse {
                    id,
                    ok: true,
                    vm_id: Some(vm_id),
                    restore_ms: Some(restore_ms),
                    exit_code: None,
                    signal: None,
                    stdout_base64: None,
                    stderr_base64: None,
                    error: None,
                }
            } else {
                vm.shutdown();
                HostResponse::err(id, "VM table lock poisoned")
            }
        }
        Err(err) => HostResponse::err(id, err.to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_exec(
    id: u64,
    vm: &Vm,
    args: &[String],
    cwd: Option<String>,
    user: Option<String>,
    caller_env: BTreeMap<String, String>,
    stdin_base64: Option<String>,
    timeout_ms: Option<u64>,
    default_user: &str,
    default_home: &str,
) -> HostResponse {
    let Some((program, rest)) = args.split_first() else {
        return HostResponse::err(id, "command requires a nonempty executable");
    };
    if program.is_empty() || args.iter().any(|arg| arg.contains('\0')) {
        return HostResponse::err(
            id,
            "command arguments must be NUL-free with a nonempty executable",
        );
    }
    if let Some(dir) = &cwd
        && (dir.is_empty() || dir.contains('\0'))
    {
        return HostResponse::err(id, "cwd must be a nonempty NUL-free string");
    }
    if let Some(u) = &user
        && (u.is_empty() || u.contains('\0'))
    {
        return HostResponse::err(id, "user must be a nonempty NUL-free string");
    }
    for (k, v) in &caller_env {
        if k.is_empty() || k.contains('\0') || v.contains('\0') {
            return HostResponse::err(id, "environment keys must be nonempty and NUL-free");
        }
    }

    let stdin = match stdin_base64 {
        Some(encoded) => match BASE64.decode(encoded.as_bytes()) {
            Ok(bytes) => Some(bytes),
            Err(err) => return HostResponse::err(id, format!("invalid stdinBase64: {err}")),
        },
        None => None,
    };

    let mut env = BTreeMap::new();
    let target_user = user.as_deref().unwrap_or(default_user);
    if target_user == default_user {
        env.insert("HOME".to_string(), default_home.to_string());
    }
    for (k, v) in caller_env {
        env.insert(k, v);
    }

    let exec_opts = ExecOptions {
        program: program.clone(),
        args: rest.to_vec(),
        cwd: Some(cwd.unwrap_or_else(|| default_home.to_string())),
        user: Some(user.unwrap_or_else(|| default_user.to_string())),
        env,
        stdin,
        timeout_ms: Some(timeout_ms.unwrap_or(DEFAULT_EXEC_TIMEOUT_MS)),
        max_buffer_bytes: Some(64 << 20),
    };

    match vm.exec(&exec_opts) {
        Ok(res) => HostResponse {
            id,
            ok: true,
            vm_id: None,
            restore_ms: None,
            exit_code: res.exit_code,
            signal: res.signal,
            stdout_base64: Some(BASE64.encode(&res.stdout)),
            stderr_base64: Some(BASE64.encode(&res.stderr)),
            error: None,
        },
        Err(err) => HostResponse::err(id, format!("{err:#}")),
    }
}

fn shutdown_all_vms(vms: &Arc<Mutex<HashMap<String, Arc<Vm>>>>) {
    if let Ok(mut guard) = vms.lock() {
        for (_, vm) in guard.drain() {
            vm.shutdown();
        }
    }
}

fn write_json_line<T: serde::Serialize>(
    out: &Arc<Mutex<io::Stdout>>,
    value: &T,
) -> Result<(), Error> {
    let line = serde_json::to_string(value).map_err(|err| Error::Protocol(err.to_string()))?;
    let mut guard = out
        .lock()
        .map_err(|_| Error::Protocol("stdout lock poisoned".into()))?;
    writeln!(guard, "{line}")?;
    guard.flush()?;
    Ok(())
}
