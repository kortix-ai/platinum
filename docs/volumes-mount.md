---
icon: FloppyDisk
sidebarTitle: Mount on your machine
title: Mount a volume on your machine
description: Mount a volume as a folder on Linux or macOS. A Drive mounts read-write and shows changes from everywhere else within seconds.
---

`pt vol mount` mounts a volume as a folder on your Linux or macOS machine. Edit its files with your usual tools. A Drive mounts read-write and live: sandboxes and other machines see your saved files, and you see theirs, within seconds.

```bash
pt vol mount data ~/data          # mounts and returns
cd ~/data && ls
pt vol unmount ~/data             # saves pending writes, then unmounts
```

## Requirements

| | Linux | macOS |
| --- | --- | --- |
| How it mounts | FUSE | The built-in NFS client, on a server that listens on `127.0.0.1` only |
| Install first | `fuse3` (`apt install fuse3`, `dnf install fuse3`) | Nothing. No kernel extension. |
| Root | Not needed | Not needed |
| CPU | x86-64, arm64 | Apple silicon, Intel |

`pt vol mount` runs `ptfs`, the mount client. It uses `ptfs` from your `PATH` when there is one. Otherwise it downloads the build for your machine once, checks it against the release's `SHA256SUMS`, and keeps it under `~/.cache/platinum/ptfs/`.

## Mount a volume

```bash
pt vol mount data ~/data                    # read-write (Drive)
pt vol mount data ~/data --read-only        # never writes
pt vol mount data ~/data-v1 --at v1         # a tag or commit, read-only
pt vol mount data ~/data --foreground       # stays attached; Ctrl-C unmounts
```

The folder must be empty. `pt vol mount` creates it when it is missing. The mount runs in the background, and its log path is printed when it is up.

How a volume mounts depends on its type and your key:

| Volume | Mount |
| --- | --- |
| Drive | Read-write, live |
| Drive, with `--at` | Read-only, as of that version |
| Disk | Read-only, as of its head when you mount it |
| Any, with a key limited to `volumes:read` | Read-only |

## Unmount

```bash
pt vol unmount ~/data
```

Unmount uploads anything still pending first. It reports a file it could not save.

## How changes move

| What | When |
| --- | --- |
| Your writes reach the volume | Linux: when you close or `fsync` the file. macOS: one second after the last write to it. Always before an unmount finishes. |
| Others see them | When they next look. Sandboxes see them at once. Another mount sees them within its refresh interval. |
| You see others' changes | Within the refresh interval (`--refresh`, default 2 s) plus a second of attribute caching |
| A file you open | Shows the version the mount last listed. A file changed elsewhere is read fresh on its next open. |

Each save uploads the whole file. A small edit to a large file sends all of it again. A file over 8 MiB goes up in 8 MiB parts, four at a time.

Two machines writing the same file at once do not merge. The last one to save wins.

## Limits

| | Behavior |
| --- | --- |
| Hard links | Not supported |
| Owners | Every file shows as yours. `chown` changes nothing. |
| Locks (`flock`, `fcntl`) | Hold on this machine only |
| Extended attributes | Not stored. On macOS, the `._*` and `.DS_Store` files macOS writes stay on your machine. |
| Fifos, sockets, devices | Not supported |
| Requests | 20 per second per mount (`--rate`). Blocks of large files, read or written, are paced at 80 per second. The first read of many small files is bound by this. |
| Local cache | Up to 10 GiB per volume of file content (`--cache-max-mb`), in your user cache folder |
| A crash or `kill -9` | Writes not yet uploaded are lost |

## Run ptfs yourself

`ptfs` takes its key from `PT_API_KEY`, or from the `default` entry (`--profile`) of `~/.config/platinum/credentials` that `pt login` writes. It never accepts a key as an argument.

```bash
export PT_API_KEY=pt_live_...
ptfs mount data ~/data            # runs until unmounted
ptfs unmount ~/data
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--api` | `https://api.platinum.dev` | API base URL (`PT_API_URL`) |
| `--read-only` | off | Never write |
| `--at REF` | head | Mount a commit, stamp or tag, read-only |
| `--refresh` | `2s` | How often a live mount checks for changes |
| `--idle` | `1s` | macOS: upload a file after this long without a write |
| `--nfs` | on for macOS | Linux: serve over NFS loopback instead of FUSE. Mounting NFS on Linux needs root. |
| `--cache DIR`, `--cache-max-mb` | user cache folder, 10240 | Content cache |
| `--rate`, `--concurrency` | 20, 8 | Requests per second and in flight |
| `--profile` | `default` | The entry of `~/.config/platinum/credentials` to use |
| `--keep-owner` | off | Show the volume's own owner and group instead of yours |

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `fusermount3: not found` or `/dev/fuse` missing | Install `fuse3`. In a container, run with `--device /dev/fuse` and the `SYS_ADMIN` capability. |
| `is not empty` | Mount on an empty folder |
| `Read-only file system` on write | The volume is a Disk, you passed `--at` or `--read-only`, or your key may only read |
| `Resource busy` on unmount | A program has a file open there. Find it with `lsof +D ~/data`. |
| A change from elsewhere does not show | Wait for the refresh interval. Then reopen the file. |
| `No space left on device` on save | The volume or your organization is full. The bytes stay on your machine while the mount runs. |
| Anything else | Read the log `pt vol mount` printed |
