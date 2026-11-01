# Guest kernel

Platinum guests boot Ubuntu's 6.8.0-88-generic kernel. This directory builds the same kernel with a few
changes that cut cold-boot time. It keeps Ubuntu's release string and module ABI, so every template and the
hosts' module disk work unchanged.

## What changes

The changes are in `guest-6.8.0-88.config`, applied on top of Ubuntu's own `config-6.8.0-88-generic`:

| change | why |
|---|---|
| `DEBUG_WX` off | The W+X page-table walk after rodata marking is a debug check that costs ~25 ms per boot. Rodata stays read-only. |
| vsock built in | pt-init and the agent no longer load three modules from a cold rootfs before the agent can listen. |
| virtiofs built in | pt-init loads it at every boot, and the signature check makes that cost ~30 ms. |
| built-in `module_blacklist` for the four modules above | Templates still carry Ubuntu's `.ko` files for them. The blacklist rejects those at once instead of failing slowly on duplicate symbols. It is compiled into the kernel, so it can never apply to a kernel that lacks the built-ins. |
| `MODULE_ALLOW_BTF_MISMATCH` | Ubuntu's modules carry BTF split against Ubuntu's vmlinux. Without this option, every module from the kmod disk (bridge, overlay, nf_tables, …) is refused with `failed to validate module BTF: -22`. |

Two boot-time patches in `patches/` change function bodies only, so no exported symbol's CRC moves:

| patch | why |
|---|---|
| `0001-8250-no-u6-fifo-probe-on-x86` | To tell a U6_16550A (an ST-Ericsson ARM SoC UART) from a 16550A, the 8250 driver counts the FIFO with a hard `mdelay(20)`. On x86 that is 20 ms of every boot ruling out a part that cannot be there. The port stays a 16550A. |
| `0002-acpi-pm-trusted-skips-monotonicity-loop` | With `acpi_pm_good` (now in the built-in cmdline) the PM timer is trusted, and its 4.5 ms `udelay(100 * j)` monotonicity loop is skipped. |

The release string stays `6.8.0-88-generic`. Ubuntu's trusted certs are compiled in
(`ubuntu-6.8.0-88-trusted-certs.pem`, which includes the build key that signs Ubuntu's modules), so module
signatures verify and the kernel stays untainted. `build-guest-kernel.sh` refuses a build in which any exported
symbol's CRC differs from Ubuntu's `Module.symvers`. Two traps to know about:

- Turning off `DEBUG_INFO_BTF` changes `struct module` and breaks 8,854 CRCs. The script keeps Ubuntu's debug
  and BTF settings and strips the image afterwards.
- No rustc means the Rust-core exports are absent. No guest module uses them.

## Measured

Prod 2026-10-30, measured from CH exec until the guest agent answers on vsock. Each run boots a fresh reflink
clone of a template with prod's CH arguments.

| host | template, shape | Ubuntu p50 | this kernel p50 |
|---|---|---|---|
| prod EPYC 8434P | platform default, 2 GB / 2 vCPU | 540 ms | 479 ms |
| prod EPYC 8434P | VULCAN runner, 16 GB / 4 vCPU | 653 ms | 597 ms |
| prod EPYC 8434P | same, 5 concurrent boots | 664 ms | 606 ms |
| dev Xeon E5-2640 v3 | platform default, 2 GB / 2 vCPU | 993 ms | 835 ms |

ptg2 (the two patches above) against ptg1, prod .126 2026-10-30, platform default, 2 GB / 2 vCPU with a NIC,
8 interleaved boots each: p50 402 -> 371 ms. Earlier rows were measured without a NIC; pt-init then waits out
its 5 x 20 ms eth0 loop, so they read ~100 ms high.

On Dev with this kernel:

- bridge, br_netfilter, veth, nf_tables, ip_tables, overlay, wireguard and tun all load, with `tainted=0`;
- giga's `flow.docker_in_sandbox` passes;
- stop and resume work.

`rodata=off` would save a further ~25 ms. It is not part of this kernel.

## Build

```
sudo bash infra/kernel/build-guest-kernel.sh      # x86_64 Ubuntu 24.04, ~16 cores, ~15 min
```

It downloads the 6.8.0-88.89 source, headers and modules packages from Launchpad. The archive pool no longer
carries them, and Launchpad does not honour Range, so a broken download starts over.

## Roll out and revert

The staged file `/var/platinum/data/templates/_kernel/vmlinux` is the only thing that changes:

```
infra/kernel/swap-guest-kernel.sh ~/.ssh/<key> ubuntu@<host> install out/vmlinux
infra/kernel/swap-guest-kernel.sh ~/.ssh/<key> ubuntu@<host> revert
```

The swap needs no env change and no agent restart.

- **What switches:** new cold boots use the new kernel at once. Running VMs, and resumes from memory snapshots,
  keep the kernel they booted with.
- **Revert:** puts back Ubuntu's file, which is kept as `vmlinux.ubuntu-0b60cec4d848`.
- **Deploys:** `deploy-hosts.sh` leaves an existing ELF vmlinux alone.
- **Reinstalls:** a host reinstall stages Ubuntu's kernel again (`get-vmlinux.sh`), which is safe because the
  two kernels are interchangeable.
