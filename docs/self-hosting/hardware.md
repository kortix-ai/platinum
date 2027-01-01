---
icon: Memory
title: Hardware
description: What a sandbox host needs, how to check a machine, and how the installer uses its disks.
---

A sandbox host needs an x86_64 CPU with hardware virtualization, exposed as `/dev/kvm`. The control plane needs none of this: it runs in Docker on any `linux/amd64` machine.

## Check the requirements

| | Requirement |
|---|---|
| CPU | x86_64 with Intel VT-x or AMD-V, exposed as `/dev/kvm` |
| RAM | 16 GB or more. The installer reserves 8 GB of it as huge pages. |
| Disk | 200 GB or more for `/var/platinum/data`. See [Plan capacity](#plan-capacity). |
| OS | Ubuntu 24.04 or 26.04. The installer needs `apt`. |
| Where | Bare metal. Nested virtualization is for evaluation only. |
| Network | `10.42.0.0/16` unused on your network. Sandboxes use it on the `pt-br0` bridge. |
| Access | An out-of-band console. The installer changes the boot parameters and reboots. |

## Check a machine before you install

Run these on the candidate host:

```bash
grep -cwE 'vmx|svm' /proc/cpuinfo   # a number above 0
ls -l /dev/kvm                      # the device exists
nproc; free -g; df -h /
```

A `0` from the first line means one of three things. The CPU has no virtualization, it is off in the firmware, or a VM hides it. On bare metal, turn on VT-x or AMD SVM in the firmware, then reboot. The installer stops when `/dev/kvm` is missing.

## Know what the installer changes

| Change | Effect |
|---|---|
| Boot parameters | SMT off (`nosmt`), `lockdown=integrity`, IOMMU on. Count physical cores, not threads. |
| Huge pages | 8 GB of RAM reserved as 2 MB pages |
| Data directory | `/var/platinum/data`, on XFS with `reflink=1` |
| Firewall | An nftables ruleset in `/etc/nftables.conf`. See [Hardening](hardening.md#tighten-the-host-firewall). |
| Reboot | Once, at the end, to apply the boot parameters |

## Plan the disk layout

Sandbox and template disks live in `/var/platinum/data`. The installer picks a layout in this order:

1. **A volume labelled `pt-data`.** The installer formats it as XFS when it is not, and mounts it.
2. **Free NVMe partitions.** With no `pt-data` volume, the installer builds one as RAID0. It uses every NVMe partition over 100 GiB that is not mounted and not in an md array.
3. **A loop file.** Otherwise, it mounts an XFS image file from the root filesystem. This also works on an ext4 root.

For the best disk speed, install the OS on a small partition and leave the rest of each drive free.

## Plan capacity

| Rule | Default | Setting |
|---|---|---|
| vCPUs offered for each CPU the host reports | 5 | `PT_CPU_OVERCOMMIT` in the host's `/etc/platinum/host.env`. `1` turns overcommit off. |
| New sandboxes go to a host only while its allocated RAM is under this share | 0.8 | `overcommit.ram_alloc_ratio` |
| No new sandboxes above this measured CPU use | 85% | `overcommit.host_cpu_refuse_pct` |
| No new sandboxes above this measured memory use | 90% | `overcommit.host_ram_refuse_pct` |
| No new sandboxes once their full disk sizes, plus the volume cache, pass this share of the data disk | 85% | Fixed |

RAM usually decides how many sandboxes fit. On a small data disk it is the disk: a sandbox counts at the full size of its disk, not at what it has written, and the host keeps 40 GB of that share free for the next one. The `overcommit.*` keys are runtime settings: see [Configuration](configuration.md#change-runtime-settings). After you change `host.env`, run `sudo systemctl restart platinum-host-agent`.

## Buy identical machines

A sandbox moves between hosts only when their CPUs and guest kernels are compatible. Identical machines keep every host a valid target for a drain or a failover.
