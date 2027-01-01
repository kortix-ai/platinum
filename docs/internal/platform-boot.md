# Platform boot

With `PT_PLATFORM_AGENT=1` on a host, every cold boot of a guest runs through an initramfs whose `/init` is the host's in-VM agent. It installs itself on the root disk, cleans the root, then execs the disk's own init. A resume from memory never boots and is unaffected.

Code: host `hosts/host-agent/cmd/host-agent/platform_boot.go`, guest `hosts/invm-agent/cmd/invm-agent/platformboot.go` and `platformboot_cleanroot.go`.

## Clean root (contract 1)

Every cold boot starts the disk's init with:

| What | How |
| --- | --- |
| An empty `/run` | A tmpfs (`mode` and owner of the disk's `/run`, `nosuid,nodev`, exec, `size=50%`). It goes where a `/run` symlink points. A `/var/run -> /run` symlink is kept as it is. |
| The image's `/run` layout | The disk's `/run` directories and symlinks (depth 4, 2048 entries) are recreated with mode and owner, so build-time dirs like `/run/sshd` or `/run/postgresql` stay. Files, sockets and fifos are not. |
| Nothing s6-overlay, the agent or the container runtimes own | `/run/s6*`, `/run/service`, `/run/uncaught-logs`, `/run/pt`, `/run/pt-vol`, `/run/.pt-vol`, `/run/platinum`, `/run/docker`, `/run/containerd` are not recreated. The skeleton is read breadth first, so the entry cap drops the deepest entries. |
| No stale pid or lock files | When the kernel boot id differs from `/var/lib/pt/last-boot-id`, regular files matching `/run/*.pid`, `/run/*.lock`, `/run/lock/*`, `/var/run/*.pid`, `/var/run/*.lock`, `/var/run/docker.pid`, `/var/run/docker/containerd/containerd.pid`, `/var/run/containerd/containerd.pid`, `/var/lock/*`, `/tmp/.X*-lock` and `/run/s6/container_environment/*` are deleted from the disk before the tmpfs goes on. Paths resolve inside the root. |
| No env secrets hidden on the disk | The s6 envdir holds what `pt-apply-env` wrote. Under the tmpfs, `scrub_env` (which skips a tmpfs envdir) could no longer reach the disk's copy, and a scrubbed snapshot would carry it to every clone, so it is deleted with the stale files. |
| A boot record | `/run/pt/boot.json`: `{"boot_id":"…","reason":"…","contract":1}`. |

`reason` is `first-boot` (no recorded id), `reboot` (a different id), `same-boot` (this boot already ran; nothing is deleted) or `boot-id-unknown` (cleaned, not recorded).

A read-only root gets the tmpfs and `boot.json` only. A step that fails is logged as `pt-boot:` on the console and the boot continues.

Bump `platformBootContract` when what the platform boot owns changes.
