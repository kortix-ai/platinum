# Template builds in VMs

A host with `PT_BUILD_VM=1` in `/etc/platinum/host.env` runs each template build in a VM of its own, made for
that build and gone when it ends. The host agent starts it, hands it the source and the login over vsock, and
takes back one disk: the template. It reads that disk's size, has `e2fsck` check it in a jail, and never mounts it.

Internal: this page is not published on the docs site (`apps/web/docs-site-exclude.txt`).

## What a host needs

| Part | Where from |
|---|---|
| The builder image, `/var/platinum/data/builds/build-vm-<version>.ext4` | `infra/build-vm/build-image.sh`; a host roll runs it with `--if-used` |
| `pt-builds.slice` | `infra/01-bootstrap.sh`, or a host roll |
| `PT_L2_ISOLATION` and `PT_GUEST_INPUT` at `enforce` | the host's profile |
| The Docker Hub mirror | `infra/scripts/install-registry-mirror.sh`, or a host roll. Without it every build counts against the pull limit of the host's address |
| Free disk | up to 256 GiB for the build, the template's cap, and the host's own reserve |

Each heartbeat of such a host says `metadata.vmBuildV`: `1` when it can build, `0` when it cannot now. Such a host
never builds another way.

- After a start of the agent it is `0` until a VM did a small build's work there, which takes some seconds.
- It falls when a part goes missing or a build's VM does not get ready. The agent tries again after a minute, then
  less often, up to every 10 minutes, and it rises by itself.
- The log says why, after `[build-vm]`.

## What it takes

- **One build at a time per host.** Others wait for the slot.
- **Memory:** a quarter of the host's, at most 16 GiB, and 512 MiB beside it. It comes off what the host
  registers for sandboxes, whether a build runs or not.
- **CPU:** half of the host's, at most 16. Under load, a sandbox goes first.
- **Disk:** sparse files, removed with the VM. A build ends when the disk comes down to the host's reserve.

## The Docker Hub mirror

A build's VM may reach one port of its host, the mirror's at `10.42.0.1`, when `PT_BUILD_VM=1`,
`platinum-registry-mirror.service` is installed and `PT_GUEST_HOST_TCP_PORTS` has its port. The agent opens it
(`nft list chain inet platinum_filter pt_guest_in`).

- A build that brings a registry login does not use it.
- A mirror that is down, slow or breaks off costs a build some seconds: the rest comes from Docker Hub, and the
  build's log says `The image mirror failed`.

## Move a region

A region is switched by its **first** such host: from then on all its builds wait for one, and none goes to
another host. Have two before you start, so that one can be away.

1. Roll the hosts, so that each has an agent that can do it, after the control plane of the same release: an
   older one does not read `vmBuildV` from a heartbeat. Nothing changes yet.
2. On two hosts at least: put `PT_BUILD_VM=1` in `host.env`, then
   `sudo bash /opt/platinum/infra/build-vm/build-image.sh`. The image is there before the agent asks for it.
3. Restart the first agent, and wait until `metadata.vmBuildV` of its host is `1`. Until then a
   new build of the region is refused with `503` and `Retry-After`.
4. Restart the second, and wait for its `1` too. Later restarts go one host at a time in the same way.
5. Run the live check: `giga.py run --target <target> --check template.build_in_vm`.

## A host that is away

- **It answers:** take `PT_BUILD_VM=1` out of `host.env` and restart the agent. Without another such host the
  region builds as before.
- **It does not answer:** drain it in the admin page, or set it to `gone`. Until then it counts, and its
  region's builds wait. A build that has waited 30 minutes fails and says why. The alert
  `builds_without_host` comes after 5.

## Not there yet

- No layer is kept between builds. Each runs every step and pulls its base image. The images of Docker Hub come by the
  host's mirror; those of other registries come from there each time.
- A static site's folder is not taken out of an image that was built in a VM.
