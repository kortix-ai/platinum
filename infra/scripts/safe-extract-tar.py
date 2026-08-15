#!/usr/bin/env python3
"""Fail-closed tar extraction for OCI root filesystems.

The destination must be a private, real directory. The complete archive is
validated before the first write so a later member cannot pivot through an
archive-created symlink or hardlink outside that directory.
"""

from __future__ import annotations

import argparse
import copy
import os
import pathlib
import posixpath
import stat
import sys
import tarfile


ALLOWED_TYPES = {tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE, tarfile.SYMTYPE, tarfile.LNKTYPE}


def safe_name(raw: str) -> str:
    if not raw or "\x00" in raw or raw.startswith("/"):
        raise ValueError(f"unsafe archive path: {raw!r}")
    clean = posixpath.normpath(raw)
    if clean == ".." or clean.startswith("../"):
        raise ValueError(f"unsafe archive path: {raw!r}")
    return clean


def safe_link_target(member_name: str, raw_target: str, *, hardlink: bool) -> tuple[str, str]:
    if not raw_target or "\x00" in raw_target:
        raise ValueError(f"unsafe link target: {raw_target!r}")
    # OCI root filesystems commonly contain absolute in-guest symlinks such as
    # /bin/sh -> /bin/busybox. Leaving that absolute target intact is unsafe:
    # tarfile would create a host-absolute symlink. Rebase it to an equivalent
    # relative link beneath the extraction root instead. Absolute hardlink
    # names are archive-root-relative by definition, so strip their root slash.
    if raw_target.startswith("/"):
        resolved = safe_name(raw_target.lstrip("/"))
        if resolved == ".":
            raise ValueError(f"unsafe link target: {raw_target!r}")
        if hardlink:
            return resolved, resolved
        base = posixpath.dirname(member_name) or "."
        return resolved, posixpath.relpath(resolved, base)
    base = "" if hardlink else posixpath.dirname(member_name)
    target = posixpath.normpath(posixpath.join(base, raw_target))
    if target == ".." or target.startswith("../"):
        raise ValueError(f"link target escapes destination: {raw_target!r}")
    return target, raw_target


def validate(archive: tarfile.TarFile, max_entries: int, max_bytes: int) -> list[tarfile.TarInfo]:
    members: list[tarfile.TarInfo] = []
    for member in archive:
        if len(members) >= max_entries:
            raise ValueError(f"archive has more than {max_entries} entries")
        members.append(copy.copy(member))

    expanded = 0
    names: dict[str, tarfile.TarInfo] = {}
    symlinks: set[str] = set()
    normalized: list[tuple[tarfile.TarInfo, str]] = []
    for member in members:
        name = safe_name(member.name)
        if name == ".":
            if member.isdir():
                continue
            raise ValueError("archive root entry is not a directory")
        if member.type not in ALLOWED_TYPES:
            raise ValueError(f"unsupported archive entry type for {member.name!r}")
        previous = names.get(name)
        if previous is not None and not (previous.isdir() and member.isdir()):
            raise ValueError(f"duplicate archive path: {member.name!r}")
        names[name] = member
        normalized.append((member, name))
        if member.isfile():
            if member.size < 0 or member.size > max_bytes - expanded:
                raise ValueError(f"archive expands beyond {max_bytes} bytes")
            expanded += member.size
        elif member.issym():
            _, extracted_target = safe_link_target(name, member.linkname, hardlink=False)
            member.linkname = extracted_target
            symlinks.add(name)
        elif member.islnk():
            _, extracted_target = safe_link_target(name, member.linkname, hardlink=True)
            member.linkname = extracted_target

    for member, name in normalized:
        parts = name.split("/")
        for index in range(1, len(parts)):
            ancestor = "/".join(parts[:index])
            if ancestor in symlinks:
                raise ValueError(f"archive path {member.name!r} descends through symlink {ancestor!r}")
        if member.islnk():
            target, _ = safe_link_target(name, member.linkname, hardlink=True)
            target_member = names.get(target)
            if target_member is None or not target_member.isfile() or target_member.issym():
                raise ValueError(f"hardlink {member.name!r} has unsafe or missing target {member.linkname!r}")
    return members


def extract(source: pathlib.Path, destination: pathlib.Path, max_entries: int, max_bytes: int) -> None:
    destination_info = destination.lstat()
    if stat.S_ISLNK(destination_info.st_mode) or not stat.S_ISDIR(destination_info.st_mode):
        raise ValueError("destination must be a real directory")
    root = destination.resolve(strict=True)

    with tarfile.open(source, mode="r:") as archive:
        members = validate(archive, max_entries, max_bytes)

        def checked(member: tarfile.TarInfo, target: str) -> tarfile.TarInfo:
            clean = safe_name(member.name)
            candidate = (root / pathlib.PurePosixPath(clean)).parent.resolve(strict=False)
            if os.path.commonpath((str(root), str(candidate))) != str(root):
                raise tarfile.FilterError(f"archive path escaped destination: {member.name!r}")
            return member

        archive.extractall(root, members=members, numeric_owner=True, filter=checked)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=pathlib.Path)
    parser.add_argument("destination", type=pathlib.Path)
    parser.add_argument("--max-entries", type=int, default=2_000_000)
    parser.add_argument("--max-bytes", type=int, default=512 << 30)
    args = parser.parse_args()
    try:
        extract(args.archive, args.destination, args.max_entries, args.max_bytes)
    except (OSError, tarfile.TarError, ValueError) as exc:
        print(f"safe tar extraction refused archive: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
