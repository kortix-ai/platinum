# Guest-only JuiceFS outage-driver fixture

This fixture is for an ephemeral KVM/QEMU guest only. It tests the candidate
outage driver's real systemd, cgroup and nftables behaviour without contacting
any real metadata service, object storage, host mount, host agent, or host
firewall.

## Required host boundary

Run a disposable QCOW2 guest with exactly two vCPUs, 2 GiB RAM, a 12 GiB
ephemeral disk, and no virtual NIC. The launcher defaults to bounded software
emulation (`QEMU_ACCEL=tcg`) so it needs no KVM group/access change; use
`QEMU_ACCEL=kvm` only when the unprivileged runner already has `/dev/kvm`:

```sh
qemu-system-x86_64 -accel tcg -cpu max -smp 2 -m 2048 \
  -drive file=/var/tmp/platinum-outage-vm/<ephemeral>.qcow2,if=virtio \
  -nic none -nographic
```

The guest uses loopback-only fixture peers: `127.0.0.2:5432` for metadata,
`127.0.0.3:443` for object storage, and `127.0.0.4:8443` for unrelated
traffic. Destroy the QCOW2 after the test.

The guest needs `systemd` as PID 1, `nft`, `python3`, Go, and copies of the
candidate driver and installer. The fixture refuses bare metal and requires a
root-owned, mode-0600 `/etc/platinum-outage-vm-fixture` marker.

The launcher pins the official Ubuntu Noble minimal AMD64 image
`https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-amd64.img`
to SHA-256 `46b0dbaffa6950a7da5ff2dc5ed34c46084610b3b6d1fae8f1ec2d7e953984a3`.
It uses QEMU user networking with no host forwards for guest-local package
provisioning, then reboots from a distinct cloud-init seed with `-nic none` for
the fault phase. Candidate files are copied into the guest and SHA-256 checked
there before the unmodified installer and driver run.

## Acceptance cases

The guest must prove all of these against the exact candidate driver:

1. Existing and new cgroup-owned traffic to the selected dependency is blocked.
2. The other dependency, unrelated traffic, and non-cgroup traffic survive.
3. SIGKILL after rule application is recovered by the systemd rollback timer.
4. A service identity change rolls back the owned table.
5. Repeat rollback is idempotent and an unrelated nft table survives.

## Observed isolated proof

The final guest run recorded all three rollback paths and full cleanup as
passing in `fault-retry.4LqJlBJJ/fault.serial`: metadata SIGKILL, object
SIGKILL, identity drift, then positive owned-table cleanup. Earlier runs found
the kernel's retired-cgroup rendering (path becomes its original inode); the
driver now permits that exact persisted inode only during rollback. This is a
fake-TCP driver fixture, not a JuiceFS data-durability or storage-outage proof.
