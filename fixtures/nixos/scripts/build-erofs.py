#!/usr/bin/env python3
"""Build a reproducible unkernel-compatible EROFS image from a rootfs staging dir and Nix closure."""

from __future__ import annotations

import argparse
import hashlib
import os
import stat
import struct
import subprocess
import sys
import tarfile
import uuid
from pathlib import Path


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Build unkernel NixOS EROFS image")
    p.add_argument("--stage", required=True, help="Staging rootfs directory")
    p.add_argument("--store-paths", required=True, help="File listing /nix/store paths in closure")
    p.add_argument("--output", required=True, help="Output .erofs path")
    p.add_argument("--mkfs-erofs", required=True, help="Path to mkfs.erofs")
    p.add_argument("--fsck-erofs", required=True, help="Path to fsck.erofs")
    p.add_argument("--distro", default="nixos", help="Distro name for KWDISTRO header")
    p.add_argument("--image-id", required=True, help="Image ID for KWDISTRO header")
    p.add_argument("--compress", default="zstd,level=15", help="EROFS compression spec (or 'none')")
    p.add_argument("--epoch", type=int, default=1700000000, help="Fixed UNIX timestamp")
    p.add_argument("--setuid", action="append", default=[], help="Guest path (no leading /) to mark 04755 root:root")
    p.add_argument("--mode", action="append", default=[], help="Override mode as path=octal (e.g. etc/shadow=0640)")
    p.add_argument("--owner", action="append", default=[], help="Override owner as prefix=uid:gid (e.g. home/user=1000:100)")
    p.add_argument("--store-gid", type=int, default=0, help="GID for /nix/store directory (e.g. 30000 for nixbld)")
    return p.parse_args()


def make_tarinfo_dir(arcname: str, uid: int = 0, gid: int = 0, mode: int = 0o755, mtime: int = 0) -> tarfile.TarInfo:
    ti = tarfile.TarInfo(name=arcname)
    ti.type = tarfile.DIRTYPE
    ti.uid = uid
    ti.gid = gid
    ti.uname = ""
    ti.gname = ""
    ti.mode = mode
    ti.mtime = mtime
    return ti


def add_path(
    tf: tarfile.TarFile,
    src: Path,
    arcname: str,
    epoch: int,
    setuid_paths: set[str],
    mode_overrides: dict[str, int],
    owner_prefixes: list[tuple[str, int, int]],
    emitted_dirs: set[str],
) -> None:
    st = os.lstat(src)
    ti = tarfile.TarInfo(name=arcname)
    ti.mtime = epoch
    ti.uid = 0
    ti.gid = 0
    ti.uname = ""
    ti.gname = ""

    for prefix, uid, gid in owner_prefixes:
        if arcname == prefix or arcname.startswith(prefix + "/"):
            ti.uid = uid
            ti.gid = gid
            break

    if stat.S_ISLNK(st.st_mode):
        ti.type = tarfile.SYMTYPE
        ti.linkname = os.readlink(src)
        ti.mode = 0o777
        tf.addfile(ti)
    elif stat.S_ISDIR(st.st_mode):
        if arcname in emitted_dirs:
            return
        emitted_dirs.add(arcname)
        ti.type = tarfile.DIRTYPE
        ti.mode = mode_overrides.get(arcname, stat.S_IMODE(st.st_mode) | 0o755 if arcname.startswith("nix/store") else stat.S_IMODE(st.st_mode))
        # Ensure directories in /nix/store are r-xr-xr-x (0555) or 0755; 0555 matches nix store semantics
        if arcname.startswith("nix/store/"):
            ti.mode = 0o555
        elif arcname in mode_overrides:
            ti.mode = mode_overrides[arcname]
        else:
            ti.mode = stat.S_IMODE(st.st_mode)
        tf.addfile(ti)
    elif stat.S_ISREG(st.st_mode):
        ti.type = tarfile.REGTYPE
        ti.size = st.st_size
        if arcname in setuid_paths:
            ti.uid = 0
            ti.gid = 0
            ti.mode = 0o4755
        elif arcname in mode_overrides:
            ti.mode = mode_overrides[arcname]
        else:
            mode = stat.S_IMODE(st.st_mode)
            if arcname.startswith("nix/store/"):
                ti.mode = 0o555 if (mode & 0o111) else 0o444
            else:
                ti.mode = mode
        with open(src, "rb") as f:
            tf.addfile(ti, f)
    else:
        raise RuntimeError(f"Unsupported file type: {src}")


def walk_tree(
    tf: tarfile.TarFile,
    root: Path,
    arc_prefix: str,
    epoch: int,
    setuid_paths: set[str],
    mode_overrides: dict[str, int],
    owner_prefixes: list[tuple[str, int, int]],
    emitted_dirs: set[str],
) -> None:
    if arc_prefix:
        add_path(tf, root, arc_prefix, epoch, setuid_paths, mode_overrides, owner_prefixes, emitted_dirs)
        if not root.is_dir() or root.is_symlink():
            return

    for dirpath, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
        dirnames.sort()
        filenames.sort()
        rel_dir = Path(dirpath).relative_to(root)
        base_arc = arc_prefix if rel_dir == Path(".") else (f"{arc_prefix}/{rel_dir.as_posix()}" if arc_prefix else rel_dir.as_posix())

        entries = sorted(dirnames + filenames)
        for name in entries:
            src = Path(dirpath) / name
            arc = f"{base_arc}/{name}" if base_arc else name
            add_path(tf, src, arc, epoch, setuid_paths, mode_overrides, owner_prefixes, emitted_dirs)


def write_kwdistro_header(img_path: Path, distro: str, image_id: str) -> None:
    size = img_path.stat().st_size
    if len(distro.encode()) > 31 or len(image_id.encode()) > 63:
        raise SystemExit(f"distro ({distro!r}) or image_id ({image_id!r}) too long for KWDISTRO header")
    # prefetch = size if <= 16 MiB else 0 (no boot-order trace hint)
    prefetch = size if size <= 16 * 1024 * 1024 else 0
    head = struct.pack(
        "<8sIIQQ32s64s",
        b"KWDISTRO",
        1,
        128,
        size,
        prefetch,
        distro.encode(),
        image_id.encode(),
    )
    with open(img_path, "r+b") as f:
        existing = f.read(1024)
        if existing.strip(b"\x00"):
            raise SystemExit(f"{img_path}: first 1024 bytes are not zero; refusing to overwrite")
        f.seek(0)
        f.write(head)


def main() -> int:
    args = parse_args()
    stage = Path(args.stage)
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)

    setuid_paths = {p.lstrip("/") for p in args.setuid}
    mode_overrides: dict[str, int] = {}
    for item in args.mode:
        path, oct_str = item.split("=", 1)
        mode_overrides[path.lstrip("/")] = int(oct_str, 8)

    owner_prefixes: list[tuple[str, int, int]] = []
    for item in args.owner:
        prefix, ug = item.split("=", 1)
        u_str, g_str = ug.split(":", 1)
        owner_prefixes.append((prefix.lstrip("/"), int(u_str), int(g_str)))
    # Sort longest prefix first
    owner_prefixes.sort(key=lambda x: len(x[0]), reverse=True)

    store_paths = [
        line.strip()
        for line in Path(args.store_paths).read_text().splitlines()
        if line.strip()
    ]
    store_paths.sort()

    fs_uuid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"unkernel:{args.image_id}"))

    mkfs_cmd = [
        args.mkfs_erofs,
        "-b", "4096",
        "-L", "kwroot",
        "-U", fs_uuid,
        "-T", str(args.epoch),
        "--tar=f",
        "-x-1",
    ]
    if args.compress != "none":
        mkfs_cmd.extend(["-z" + args.compress, "-C131072", "-Efragments"])
    mkfs_cmd.append(str(output))

    print(f"[build-erofs] Running: {' '.join(mkfs_cmd)}", file=sys.stderr)
    proc = subprocess.Popen(mkfs_cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None

    emitted_dirs: set[str] = set()
    try:
        with tarfile.open(fileobj=proc.stdin, mode="w|", format=tarfile.PAX_FORMAT) as tf:
            # 1. Stage rootfs tree
            walk_tree(tf, stage, "", args.epoch, setuid_paths, mode_overrides, owner_prefixes, emitted_dirs)

            # 2. Ensure /nix and /nix/store exist
            for d, gid, mode in [("nix", 0, 0o755), ("nix/store", args.store_gid, 0o1775)]:
                if d not in emitted_dirs:
                    emitted_dirs.add(d)
                    tf.addfile(make_tarinfo_dir(d, uid=0, gid=gid, mode=mode, mtime=args.epoch))

            # 3. Nix store closure
            for sp in store_paths:
                src = Path(sp)
                arc = sp.lstrip("/")
                walk_tree(tf, src, arc, args.epoch, setuid_paths, mode_overrides, owner_prefixes, emitted_dirs)
    finally:
        proc.stdin.close()

    rc = proc.wait()
    if rc != 0:
        raise SystemExit(f"mkfs.erofs failed with exit code {rc}")

    # Verify with fsck.erofs before writing KWDISTRO header (and after)
    subprocess.run([args.fsck_erofs, str(output)], check=True)
    write_kwdistro_header(output, args.distro, args.image_id)
    subprocess.run([args.fsck_erofs, str(output)], check=True)

    size_mib = output.stat().st_size / (1024 * 1024)
    sha256 = hashlib.sha256(output.read_bytes()).hexdigest()
    print(f"[build-erofs] Built {output} ({size_mib:.2f} MiB, sha256={sha256[:16]}...)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
