// A REAL box, recorded. Every value below was read off midday-hot-storage
// (Scaleway EM-B130E-NVMe, Ubuntu 24.04, two NVMe disks in two RAID1 arrays,
// no spare device) on 2026-09-19 with read-only commands: `lsblk -J -b`,
// `findmnt -J -b`, `ip -j addr`, `ls -l /dev/disk/by-id`, `ls -l /dev/md`,
// `cat /proc/swaps`, `/etc/os-release`, `/proc/meminfo`, and a walk of
// /sys/class/block recording each entry's realpath, whether it is a partition,
// and its slaves/holders.
//
// It is a recording, not a live probe — storageNodeInventoryContract.test.ts
// says so in its own header and explains what that does and does not prove.
// Nothing here is edited: the box's layout is the interesting part of it. Both
// physical disks carry OS roles (/boot/efi on nvme0n1p1, / and /boot on arrays
// striped across p4 and p3 of both), which is precisely the case the old
// inventory reported as unblocked.

export type StorageNodeProbeFixture = {
  lsblkJson: unknown;
  findmntJson: unknown;
  ipAddrJson: unknown;
  /** /dev/disk/by-id link name -> the /dev node it resolves to. */
  byId: Record<string, string>;
  /** /dev/md link name -> the /dev node it resolves to. The colon form in a
   *  name here is what foreign_homehost() reads. */
  devMd: Record<string, string>;
  /** /sys/class/block/<name>: where it really lives, and what it is made of. */
  sysfs: Record<string, { real: string; partition: boolean; slaves: string[]; holders: string[] }>;
  /** `findmnt -n -o SOURCE --target <path>` for each OS_ROLE_PATHS entry that
   *  resolved. A path absent here is one findmnt answered nothing for. */
  findmntTarget: Record<string, string>;
  procSwaps: string;
  osRelease: string;
  procMeminfo: string;
};

export const MIDDAY_HOT_STORAGE_PROBE: StorageNodeProbeFixture = {
  "lsblkJson": {
    "blockdevices": [
      {
        "name": "nvme0n1",
        "path": "/dev/nvme0n1",
        "type": "disk",
        "size": 1024209543168,
        "rota": false,
        "rm": false,
        "model": "SAMSUNG MZVLQ1T0HBLB-00B00",
        "serial": "S6F7NU0T800383",
        "wwn": "eui.002538d821a105f1",
        "fstype": null,
        "label": null,
        "pttype": "gpt",
        "mountpoint": null,
        "children": [
          {
            "name": "nvme0n1p1",
            "path": "/dev/nvme0n1p1",
            "type": "part",
            "size": 536870912,
            "rota": false,
            "rm": false,
            "model": null,
            "serial": null,
            "wwn": "eui.002538d821a105f1",
            "fstype": "vfat",
            "label": "UEFI",
            "pttype": "gpt",
            "mountpoint": "/boot/efi"
          },
          {
            "name": "nvme0n1p2",
            "path": "/dev/nvme0n1p2",
            "type": "part",
            "size": 4294967296,
            "rota": false,
            "rm": false,
            "model": null,
            "serial": null,
            "wwn": "eui.002538d821a105f1",
            "fstype": "swap",
            "label": null,
            "pttype": "gpt",
            "mountpoint": null
          },
          {
            "name": "nvme0n1p3",
            "path": "/dev/nvme0n1p3",
            "type": "part",
            "size": 536870912,
            "rota": false,
            "rm": false,
            "model": null,
            "serial": null,
            "wwn": "eui.002538d821a105f1",
            "fstype": "linux_raid_member",
            "label": "localhost:0",
            "pttype": "gpt",
            "mountpoint": null,
            "children": [
              {
                "name": "md0",
                "path": "/dev/md0",
                "type": "raid1",
                "size": 535822336,
                "rota": false,
                "rm": false,
                "model": null,
                "serial": null,
                "wwn": null,
                "fstype": "ext4",
                "label": "BOOT",
                "pttype": null,
                "mountpoint": "/boot"
              }
            ]
          },
          {
            "name": "nvme0n1p4",
            "path": "/dev/nvme0n1p4",
            "type": "part",
            "size": 1018839768576,
            "rota": false,
            "rm": false,
            "model": null,
            "serial": null,
            "wwn": "eui.002538d821a105f1",
            "fstype": "linux_raid_member",
            "label": "localhost:1",
            "pttype": "gpt",
            "mountpoint": null,
            "children": [
              {
                "name": "md1",
                "path": "/dev/md1",
                "type": "raid1",
                "size": 1018704494592,
                "rota": false,
                "rm": false,
                "model": null,
                "serial": null,
                "wwn": null,
                "fstype": "ext4",
                "label": "ROOT",
                "pttype": null,
                "mountpoint": "/"
              }
            ]
          }
        ]
      },
      {
        "name": "nvme1n1",
        "path": "/dev/nvme1n1",
        "type": "disk",
        "size": 1024209543168,
        "rota": false,
        "rm": false,
        "model": "SAMSUNG MZVLQ1T0HBLB-00B00",
        "serial": "S6F7NU0T800369",
        "wwn": "eui.002538d821a105e3",
        "fstype": null,
        "label": null,
        "pttype": "gpt",
        "mountpoint": null,
        "children": [
          {
            "name": "nvme1n1p1",
            "path": "/dev/nvme1n1p1",
            "type": "part",
            "size": 536870912,
            "rota": false,
            "rm": false,
            "model": null,
            "serial": null,
            "wwn": "eui.002538d821a105e3",
            "fstype": null,
            "label": null,
            "pttype": "gpt",
            "mountpoint": null
          },
          {
            "name": "nvme1n1p2",
            "path": "/dev/nvme1n1p2",
            "type": "part",
            "size": 4294967296,
            "rota": false,
            "rm": false,
            "model": null,
            "serial": null,
            "wwn": "eui.002538d821a105e3",
            "fstype": "swap",
            "label": null,
            "pttype": "gpt",
            "mountpoint": null
          },
          {
            "name": "nvme1n1p3",
            "path": "/dev/nvme1n1p3",
            "type": "part",
            "size": 536870912,
            "rota": false,
            "rm": false,
            "model": null,
            "serial": null,
            "wwn": "eui.002538d821a105e3",
            "fstype": "linux_raid_member",
            "label": "localhost:0",
            "pttype": "gpt",
            "mountpoint": null,
            "children": [
              {
                "name": "md0",
                "path": "/dev/md0",
                "type": "raid1",
                "size": 535822336,
                "rota": false,
                "rm": false,
                "model": null,
                "serial": null,
                "wwn": null,
                "fstype": "ext4",
                "label": "BOOT",
                "pttype": null,
                "mountpoint": "/boot"
              }
            ]
          },
          {
            "name": "nvme1n1p4",
            "path": "/dev/nvme1n1p4",
            "type": "part",
            "size": 1018839768576,
            "rota": false,
            "rm": false,
            "model": null,
            "serial": null,
            "wwn": "eui.002538d821a105e3",
            "fstype": "linux_raid_member",
            "label": "localhost:1",
            "pttype": "gpt",
            "mountpoint": null,
            "children": [
              {
                "name": "md1",
                "path": "/dev/md1",
                "type": "raid1",
                "size": 1018704494592,
                "rota": false,
                "rm": false,
                "model": null,
                "serial": null,
                "wwn": null,
                "fstype": "ext4",
                "label": "ROOT",
                "pttype": null,
                "mountpoint": "/"
              }
            ]
          }
        ]
      }
    ]
  },
  "findmntJson": {
    "filesystems": [
      {
        "target": "/",
        "source": "/dev/md1",
        "fstype": "ext4",
        "size": 1001562161152,
        "avail": 942508896256,
        "options": "rw,relatime,errors=remount-ro,stripe=32",
        "children": [
          {
            "target": "/sys",
            "source": "sysfs",
            "fstype": "sysfs",
            "size": 0,
            "avail": 0,
            "options": "rw,nosuid,nodev,noexec,relatime",
            "children": [
              {
                "target": "/sys/firmware/efi/efivars",
                "source": "efivarfs",
                "fstype": "efivarfs",
                "size": 262144,
                "avail": 231480,
                "options": "rw,nosuid,nodev,noexec,relatime"
              },
              {
                "target": "/sys/kernel/security",
                "source": "securityfs",
                "fstype": "securityfs",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,noexec,relatime"
              },
              {
                "target": "/sys/fs/cgroup",
                "source": "cgroup2",
                "fstype": "cgroup2",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,noexec,relatime,nsdelegate,memory_recursiveprot"
              },
              {
                "target": "/sys/fs/pstore",
                "source": "pstore",
                "fstype": "pstore",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,noexec,relatime"
              },
              {
                "target": "/sys/fs/bpf",
                "source": "bpf",
                "fstype": "bpf",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,noexec,relatime,mode=700"
              },
              {
                "target": "/sys/kernel/debug",
                "source": "debugfs",
                "fstype": "debugfs",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,noexec,relatime"
              },
              {
                "target": "/sys/kernel/tracing",
                "source": "tracefs",
                "fstype": "tracefs",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,noexec,relatime"
              },
              {
                "target": "/sys/fs/fuse/connections",
                "source": "fusectl",
                "fstype": "fusectl",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,noexec,relatime"
              },
              {
                "target": "/sys/kernel/config",
                "source": "configfs",
                "fstype": "configfs",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,noexec,relatime"
              }
            ]
          },
          {
            "target": "/proc",
            "source": "proc",
            "fstype": "proc",
            "size": 0,
            "avail": 0,
            "options": "rw,nosuid,nodev,noexec,relatime",
            "children": [
              {
                "target": "/proc/sys/fs/binfmt_misc",
                "source": "systemd-1",
                "fstype": "autofs",
                "size": 0,
                "avail": 0,
                "options": "rw,relatime,fd=32,pgrp=1,timeout=0,minproto=5,maxproto=5,direct,pipe_ino=1772",
                "children": [
                  {
                    "target": "/proc/sys/fs/binfmt_misc",
                    "source": "binfmt_misc",
                    "fstype": "binfmt_misc",
                    "size": 0,
                    "avail": 0,
                    "options": "rw,nosuid,nodev,noexec,relatime"
                  }
                ]
              }
            ]
          },
          {
            "target": "/dev",
            "source": "udev",
            "fstype": "devtmpfs",
            "size": 32406745088,
            "avail": 32406745088,
            "options": "rw,nosuid,relatime,size=31647212k,nr_inodes=7911803,mode=755,inode64",
            "children": [
              {
                "target": "/dev/pts",
                "source": "devpts",
                "fstype": "devpts",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,noexec,relatime,gid=5,mode=620,ptmxmode=000"
              },
              {
                "target": "/dev/shm",
                "source": "tmpfs",
                "fstype": "tmpfs",
                "size": 32448626688,
                "avail": 32448626688,
                "options": "rw,nosuid,nodev,inode64"
              },
              {
                "target": "/dev/hugepages",
                "source": "hugetlbfs",
                "fstype": "hugetlbfs",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,relatime,pagesize=2M"
              },
              {
                "target": "/dev/mqueue",
                "source": "mqueue",
                "fstype": "mqueue",
                "size": 0,
                "avail": 0,
                "options": "rw,nosuid,nodev,noexec,relatime"
              }
            ]
          },
          {
            "target": "/run",
            "source": "tmpfs",
            "fstype": "tmpfs",
            "size": 6489726976,
            "avail": 6488145920,
            "options": "rw,nosuid,nodev,noexec,relatime,size=6337624k,mode=755,inode64",
            "children": [
              {
                "target": "/run/lock",
                "source": "tmpfs",
                "fstype": "tmpfs",
                "size": 5242880,
                "avail": 5242880,
                "options": "rw,nosuid,nodev,noexec,relatime,size=5120k,inode64"
              },
              {
                "target": "/run/user/1000",
                "source": "tmpfs",
                "fstype": "tmpfs",
                "size": 6489722880,
                "avail": 6489710592,
                "options": "rw,nosuid,nodev,relatime,size=6337620k,nr_inodes=1584405,mode=700,uid=1000,gid=1000,inode64"
              }
            ]
          },
          {
            "target": "/boot",
            "source": "/dev/md0",
            "fstype": "ext4",
            "size": 491472896,
            "avail": 351154176,
            "options": "rw,relatime,stripe=128",
            "children": [
              {
                "target": "/boot/efi",
                "source": "/dev/nvme0n1p1",
                "fstype": "vfat",
                "size": 535805952,
                "avail": 529367040,
                "options": "rw,relatime,fmask=0077,dmask=0077,codepage=437,iocharset=iso8859-1,shortname=mixed,errors=remount-ro"
              }
            ]
          },
          {
            "target": "/tmp/TestMountLargeFile2934245813/001",
            "source": "ptlixfs:vol_test",
            "fstype": "fuse.ptlixfs",
            "size": null,
            "avail": null,
            "options": "rw,nosuid,nodev,relatime,user_id=1000,group_id=1000,max_read=131072"
          }
        ]
      }
    ]
  },
  "ipAddrJson": [
    {
      "ifindex": 1,
      "ifname": "lo",
      "flags": [
        "LOOPBACK",
        "UP",
        "LOWER_UP"
      ],
      "mtu": 65536,
      "qdisc": "noqueue",
      "operstate": "UNKNOWN",
      "group": "default",
      "txqlen": 1000,
      "link_type": "loopback",
      "address": "00:00:00:00:00:00",
      "broadcast": "00:00:00:00:00:00",
      "addr_info": [
        {
          "family": "inet",
          "local": "127.0.0.1",
          "prefixlen": 8,
          "scope": "host",
          "label": "lo",
          "valid_life_time": 4294967295,
          "preferred_life_time": 4294967295
        },
        {
          "family": "inet6",
          "local": "::1",
          "prefixlen": 128,
          "scope": "host",
          "noprefixroute": true,
          "valid_life_time": 4294967295,
          "preferred_life_time": 4294967295
        }
      ]
    },
    {
      "ifindex": 2,
      "ifname": "enp3s0f0np0",
      "flags": [
        "BROADCAST",
        "MULTICAST",
        "UP",
        "LOWER_UP"
      ],
      "mtu": 1500,
      "qdisc": "mq",
      "operstate": "UP",
      "group": "default",
      "txqlen": 1000,
      "link_type": "ether",
      "address": "9c:6b:00:e3:35:2a",
      "broadcast": "ff:ff:ff:ff:ff:ff",
      "addr_info": [
        {
          "family": "inet",
          "local": "51.159.203.252",
          "prefixlen": 24,
          "metric": 100,
          "broadcast": "51.159.203.255",
          "scope": "global",
          "dynamic": true,
          "label": "enp3s0f0np0",
          "valid_life_time": 357696155,
          "preferred_life_time": 357696155
        },
        {
          "family": "inet6",
          "local": "2001:bc8:1201:74c:9e6b:ff:fee3:352a",
          "prefixlen": 64,
          "scope": "global",
          "dynamic": true,
          "mngtmpaddr": true,
          "noprefixroute": true,
          "valid_life_time": 2591999,
          "preferred_life_time": 604799
        },
        {
          "family": "inet6",
          "local": "fe80::9e6b:ff:fee3:352a",
          "prefixlen": 64,
          "scope": "link",
          "valid_life_time": 4294967295,
          "preferred_life_time": 4294967295
        }
      ]
    },
    {
      "ifindex": 3,
      "ifname": "enp3s0f1np1",
      "flags": [
        "BROADCAST",
        "MULTICAST"
      ],
      "mtu": 1500,
      "qdisc": "noop",
      "operstate": "DOWN",
      "group": "default",
      "txqlen": 1000,
      "link_type": "ether",
      "address": "9c:6b:00:e3:35:2b",
      "broadcast": "ff:ff:ff:ff:ff:ff",
      "addr_info": []
    },
    {
      "ifindex": 4,
      "ifname": "enx9ef96fcd0d4c",
      "flags": [
        "BROADCAST",
        "MULTICAST"
      ],
      "mtu": 1500,
      "qdisc": "noop",
      "operstate": "DOWN",
      "group": "default",
      "txqlen": 1000,
      "link_type": "ether",
      "address": "9e:f9:6f:cd:0d:4c",
      "broadcast": "ff:ff:ff:ff:ff:ff",
      "addr_info": []
    },
    {
      "ifindex": 5,
      "ifname": "tailscale0",
      "flags": [
        "POINTOPOINT",
        "MULTICAST",
        "NOARP",
        "UP",
        "LOWER_UP"
      ],
      "mtu": 1280,
      "qdisc": "fq_codel",
      "operstate": "UNKNOWN",
      "group": "default",
      "txqlen": 500,
      "link_type": "none",
      "addr_info": [
        {
          "family": "inet",
          "local": "100.110.106.21",
          "prefixlen": 32,
          "scope": "global",
          "label": "tailscale0",
          "valid_life_time": 4294967295,
          "preferred_life_time": 4294967295
        },
        {
          "family": "inet6",
          "local": "fd7a:115c:a1e0::e928:6a16",
          "prefixlen": 128,
          "scope": "global",
          "valid_life_time": 4294967295,
          "preferred_life_time": 4294967295
        },
        {
          "family": "inet6",
          "local": "fe80::7fa2:dec9:2c3b:18f4",
          "prefixlen": 64,
          "scope": "link",
          "stable-privacy": true,
          "valid_life_time": 4294967295,
          "preferred_life_time": 4294967295
        }
      ]
    }
  ],
  "byId": {
    "md-name-localhost:0": "/dev/md0",
    "md-name-localhost:1": "/dev/md1",
    "md-uuid-11f7cc6a:6a3fe79e:a8bbd9b1:a2a3e351": "/dev/md0",
    "md-uuid-c46c2f4d:b6a5b467:20d51af1:86cbf738": "/dev/md1",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369": "/dev/nvme1n1",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369-part1": "/dev/nvme1n1p1",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369-part2": "/dev/nvme1n1p2",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369-part3": "/dev/nvme1n1p3",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369-part4": "/dev/nvme1n1p4",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369_1": "/dev/nvme1n1",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369_1-part1": "/dev/nvme1n1p1",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369_1-part2": "/dev/nvme1n1p2",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369_1-part3": "/dev/nvme1n1p3",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800369_1-part4": "/dev/nvme1n1p4",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383": "/dev/nvme0n1",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383-part1": "/dev/nvme0n1p1",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383-part2": "/dev/nvme0n1p2",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383-part3": "/dev/nvme0n1p3",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383-part4": "/dev/nvme0n1p4",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383_1": "/dev/nvme0n1",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383_1-part1": "/dev/nvme0n1p1",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383_1-part2": "/dev/nvme0n1p2",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383_1-part3": "/dev/nvme0n1p3",
    "nvme-SAMSUNG_MZVLQ1T0HBLB-00B00_S6F7NU0T800383_1-part4": "/dev/nvme0n1p4",
    "nvme-eui.002538d821a105e3": "/dev/nvme1n1",
    "nvme-eui.002538d821a105e3-part1": "/dev/nvme1n1p1",
    "nvme-eui.002538d821a105e3-part2": "/dev/nvme1n1p2",
    "nvme-eui.002538d821a105e3-part3": "/dev/nvme1n1p3",
    "nvme-eui.002538d821a105e3-part4": "/dev/nvme1n1p4",
    "nvme-eui.002538d821a105f1": "/dev/nvme0n1",
    "nvme-eui.002538d821a105f1-part1": "/dev/nvme0n1p1",
    "nvme-eui.002538d821a105f1-part2": "/dev/nvme0n1p2",
    "nvme-eui.002538d821a105f1-part3": "/dev/nvme0n1p3",
    "nvme-eui.002538d821a105f1-part4": "/dev/nvme0n1p4"
  },
  "devMd": {
    "0": "/dev/md0",
    "1": "/dev/md1"
  },
  "sysfs": {
    "loop0": {
      "real": "/sys/devices/virtual/block/loop0",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "loop1": {
      "real": "/sys/devices/virtual/block/loop1",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "loop2": {
      "real": "/sys/devices/virtual/block/loop2",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "loop3": {
      "real": "/sys/devices/virtual/block/loop3",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "loop4": {
      "real": "/sys/devices/virtual/block/loop4",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "loop5": {
      "real": "/sys/devices/virtual/block/loop5",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "loop6": {
      "real": "/sys/devices/virtual/block/loop6",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "loop7": {
      "real": "/sys/devices/virtual/block/loop7",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "md0": {
      "real": "/sys/devices/virtual/block/md0",
      "partition": false,
      "slaves": [
        "nvme0n1p3",
        "nvme1n1p3"
      ],
      "holders": []
    },
    "md1": {
      "real": "/sys/devices/virtual/block/md1",
      "partition": false,
      "slaves": [
        "nvme0n1p4",
        "nvme1n1p4"
      ],
      "holders": []
    },
    "nvme0n1": {
      "real": "/sys/devices/pci0000:00/0000:00:01.1/0000:01:00.0/nvme/nvme0/nvme0n1",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "nvme0n1p1": {
      "real": "/sys/devices/pci0000:00/0000:00:01.1/0000:01:00.0/nvme/nvme0/nvme0n1/nvme0n1p1",
      "partition": true,
      "slaves": [],
      "holders": []
    },
    "nvme0n1p2": {
      "real": "/sys/devices/pci0000:00/0000:00:01.1/0000:01:00.0/nvme/nvme0/nvme0n1/nvme0n1p2",
      "partition": true,
      "slaves": [],
      "holders": []
    },
    "nvme0n1p3": {
      "real": "/sys/devices/pci0000:00/0000:00:01.1/0000:01:00.0/nvme/nvme0/nvme0n1/nvme0n1p3",
      "partition": true,
      "slaves": [],
      "holders": []
    },
    "nvme0n1p4": {
      "real": "/sys/devices/pci0000:00/0000:00:01.1/0000:01:00.0/nvme/nvme0/nvme0n1/nvme0n1p4",
      "partition": true,
      "slaves": [],
      "holders": []
    },
    "nvme1n1": {
      "real": "/sys/devices/pci0000:00/0000:00:01.2/0000:02:00.0/nvme/nvme1/nvme1n1",
      "partition": false,
      "slaves": [],
      "holders": []
    },
    "nvme1n1p1": {
      "real": "/sys/devices/pci0000:00/0000:00:01.2/0000:02:00.0/nvme/nvme1/nvme1n1/nvme1n1p1",
      "partition": true,
      "slaves": [],
      "holders": []
    },
    "nvme1n1p2": {
      "real": "/sys/devices/pci0000:00/0000:00:01.2/0000:02:00.0/nvme/nvme1/nvme1n1/nvme1n1p2",
      "partition": true,
      "slaves": [],
      "holders": []
    },
    "nvme1n1p3": {
      "real": "/sys/devices/pci0000:00/0000:00:01.2/0000:02:00.0/nvme/nvme1/nvme1n1/nvme1n1p3",
      "partition": true,
      "slaves": [],
      "holders": []
    },
    "nvme1n1p4": {
      "real": "/sys/devices/pci0000:00/0000:00:01.2/0000:02:00.0/nvme/nvme1/nvme1n1/nvme1n1p4",
      "partition": true,
      "slaves": [],
      "holders": []
    }
  },
  "findmntTarget": {
    "/": "/dev/md1",
    "/boot": "/dev/md0",
    "/boot/efi": "/dev/nvme0n1p1",
    "/var": "/dev/md1",
    "/var/log": "/dev/md1",
    "/var/lib": "/dev/md1",
    "/usr": "/dev/md1",
    "/etc": "/dev/md1",
    "/home": "/dev/md1",
    "/opt": "/dev/md1",
    "/srv": "/dev/md1",
    "/tmp": "/dev/md1",
    "/root": "/dev/md1"
  },
  "procSwaps": "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n",
  "osRelease": "PRETTY_NAME=\"Ubuntu 24.04.3 LTS\"\nNAME=\"Ubuntu\"\nVERSION_ID=\"24.04\"\nID=ubuntu\n",
  "procMeminfo": "MemTotal:       63376228 kB\nMemFree:        59324044 kB\n"
};
