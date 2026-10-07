# Guest kernel

A Platinum sandbox is a VM. The guest kernel provides what a Linux VM provides,
so software that runs on an ordinary VM runs in a sandbox without a build option.

## What the guest provides

The guest boots Ubuntu's 6.8.0-88 kernel, built by Platinum with these
subsystems compiled in (not as loadable modules):

| Area | Built in | What works |
|---|---|---|
| Container networking | bridge, br_netfilter, veth, vxlan, macvlan, ipvlan, dummy, geneve, bonding, vrf | Docker/Podman default and user-defined networks, Compose, kind, k3s, CNI plugins |
| Firewall and NAT | netfilter, nf_tables, x_tables, conntrack, NAT, ip_set, IPVS, ebtables | iptables (nft and legacy), ip6tables, nft, port publishing, kube-proxy |
| Tunnels and VPN | WireGuard, TUN/TAP, GRE, IPIP, SIT, XFRM/IPsec | Tailscale kernel mode, WireGuard, VPN clients |
| Traffic control | `net/sched` qdiscs, classifiers, actions | `tc`, netem fault injection, Cilium-style BPF classifiers |
| Filesystems | overlayfs, FUSE, virtiofs, squashfs, isofs, erofs, autofs, binfmt_misc | overlay2, sshfs/rclone, snaps/AppImage, multi-arch emulation |
| Block | loop, nbd | image tooling, qemu-nbd |

Install the engine in your image (`curl -fsSL https://get.docker.com | sh`,
`apt-get install podman`) and start it. No `kmod` or `modprobe` is needed.

At boot the guest also gets:

- `fs.inotify.max_user_watches=524288`, `fs.inotify.max_user_instances=8192`,
  `vm.max_map_count=1048576` and `kernel.pid_max=4194304` (kernel command
  line). Your image's own `/etc/sysctl.d` and `/usr/lib/sysctl.d` files apply
  after these and win, as on any VM.
- `binfmt_misc` mounted at `/proc/sys/fs/binfmt_misc`.
- `/dev/fuse` mode 0666.
- cgroup v2 with the `cpuset cpu io memory hugetlb pids rdma misc` controllers.

Not provided: `/dev/kvm` (no nested virtualization), outbound SMTP (ports 25,
465, 587 and 2525 are blocked by the network), IPv6 egress.

## Loadable modules

Drivers outside the built-in set stay loadable modules and are not in a
template unless it asks for them: `.containerRuntime()` (TypeScript),
`.container_runtime()` (Python) or the REST step
`{ "op": "kernel_modules", "profile": "container" }` copies the kernel's
module tree (about 145 MB, compressed) into the template.

## Operators

`infra/kernel/` holds everything:

| File | Purpose |
|---|---|
| `guest-kernel.inputs` | pinned inputs: Ubuntu source tag + commit, the Ubuntu modules package whose config is the base |
| `builtin-dirs.txt` | module directories built in |
| `required-builtin.txt` | options the build must have as `=y`; the config step fails otherwise |
| `make-guest-config.sh` | Ubuntu config → guest config (`localyesconfig` maps modules to options, `olddefconfig` resolves dependencies) |
| `build-guest-kernel.sh` | full build → `vmlinux`, `modules-<kver>.tar.zst`, `config`, `SHA256SUMS` |
| `guest-kernel.lock` | the reviewed artifact: kernel release and sha256 of each file |
| `install-guest-kernel.sh` | host side: `stage <dir-or-url>`, `activate`, `rollback`, `status` |

Every template boots `_kernel/vmlinux` (`templates.kernel_path`). `activate`
replaces that file atomically, keeping the previous kernel as `vmlinux.stock`;
`rollback` restores it. A cold boot picks the active kernel up; a VM resumed
from a memory snapshot keeps the kernel it booted with, so a template with a
warm (stateful) snapshot needs a re-capture to get it. Rolling out: stage on
every host, activate one Development host, compare cold-boot latency and
guest memory with the stock kernel, then activate per lane.

Updating: bump `guest-kernel.inputs` (with the host kernel pin), run
`build-guest-kernel.sh`, boot-test, write the new hashes into
`guest-kernel.lock`, publish the artifact, then stage and activate.
