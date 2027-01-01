// What to do with a delivered server so it becomes a Platinum host.
//
// The installer (`/install.sh`, then infra/01-bootstrap.sh) expects:
// - Ubuntu 24.04 (host-install.sh header);
// - a SMALL OS on RAID1 and the rest of every NVMe left as FREE, unmounted,
//   non-RAID partitions >100 GiB: setup-data-raid0.sh turns those into the
//   RAID0 xfs reflink volume `pt-data` (docs/host-disk-layout.md);
// - PROVIDER_REGION / zone passed explicitly (host-install refuses without it).

import { sumDisk, type Offer } from './types';

export function installimageConfig(hostname: string): string {
  // The OS mirror uses the first two NVMes; every other NVMe stays whole for pt-data.
  return [
    'DRIVE1 /dev/nvme0n1',
    'DRIVE2 /dev/nvme1n1',
    'SWRAID 1',
    'SWRAIDLEVEL 1',
    'BOOTLOADER grub',
    `HOSTNAME ${hostname}`,
    'PART /boot/efi esp 256M',
    'PART swap swap 4G',
    'PART /boot ext3 1024M',
    'PART / ext4 64G',
    '# no "all" partition: the rest of each NVMe stays unallocated for pt-data',
    'IMAGE /root/.oldroot/nfs/images/Ubuntu-2404-noble-amd64-base.tar.gz',
  ].join('\n');
}

export function onboardHint(o: Offer | null, opts: { region: string; zone?: string; api: string; hostname: string; source?: string }): string {
  const vendor = o?.source ?? opts.source ?? 'hetzner-auction';
  const zone = opts.zone ?? opts.region;
  const nvme = o ? sumDisk(o, ['nvme']) : 0;
  const lines: string[] = [];
  const n = (s: string) => lines.push(s);
  n(`# Onboard ${o ? o.name + ' (' + o.location.dc + ')' : 'a delivered server'} as a Platinum host`);
  n('');
  if (vendor.startsWith('hetzner')) {
    n('## 1. OS: Ubuntu 24.04, small RAID1 OS, NVMe rest left free');
    n('Robot > the server > Rescue: activate Linux 64-bit rescue with your SSH key, then "Reset" (hardware reset). SSH in as root, then:');
    n('');
    n("cat > /autosetup <<'EOF'");
    n(installimageConfig(opts.hostname));
    n('EOF');
    n('installimage -a -c /autosetup && reboot');
    n('');
    n('After the reboot, give every NVMe its free space as one partition (no filesystem, not RAID; setup-data-raid0.sh needs partitions >100 GiB):');
    n('for d in /dev/nvme*n1; do sgdisk -n 0:0:0 -t 0:8300 "$d"; done; partprobe');
  } else if (vendor === 'scaleway') {
    n('## 1. OS: Ubuntu 24.04 with custom partitioning');
    n('Install Ubuntu 24.04 with a ~64 GB RAID1 OS slice and the rest of both NVMes as free partitions (docs/host-disk-layout.md, Scaleway "custom partitioning").');
  } else {
    n('## 1. OS: Ubuntu 24.04 with custom partitioning');
    n('OVH manager > Install > Ubuntu 24.04 (ubuntu2404-server_64) > custom partitioning: / 64 GB on RAID1, swap 4 GB, leave the rest of every NVMe unpartitioned; then create one partition per NVMe on the free space (sgdisk -n 0:0:0, no filesystem).');
  }
  n('');
  n('## 2. Mint a single-use bootstrap token');
  n(`Admin UI: https://platinum.dev/admin > hosts > "add host · mint bootstrap token" (region ${opts.region}, zone ${zone}), or:`);
  n(`curl -fsS -X POST -H "Authorization: Bearer $PT_ADMIN_TOKEN" -H 'Content-Type: application/json' \\`);
  n(`  -d '{"label":"${opts.hostname}","region":"${opts.region}","zone":"${zone}"}' ${opts.api}/v1/admin/hosts/bootstrap-tokens`);
  n('The response carries `install_command` and `token_returned_once` (htok_…). It is shown once.');
  n('');
  n('## 3. Install on the server (as root)');
  n(`curl -fsSL -H 'Authorization: Bearer htok_…' ${opts.api}/install.sh | sudo bash -s -- htok_… ${opts.api} ${opts.region} ${zone}`);
  n('01-bootstrap.sh builds pt-data (RAID0, xfs reflink) from the free NVMe partitions, sets nosmt + IOMMU in GRUB, and reboots are needed for GRUB to apply.');
  n('');
  n('## 4. Verify');
  n(`- the host registers: GET ${opts.api}/v1/admin/hosts shows ${opts.hostname} state=ready`);
  n(`- cpu_total = physical cores × 5${o?.cpu.cores ? ` = ${o.cpu.cores * 5}` : ''}; ram_total_mb ≈ ${o ? Math.round(o.ramGb * 1024 * 0.982) : 'RAM GB × 1006'}; disk_total_gb ≈ ${nvme ? nvme - 70 : 'NVMe total − OS slice'}`);
  n('  (cpu_total 2× that number means nosmt did not apply: reboot once after install)');
  n(`- GET ${opts.api}/internal/admin/capacity-plan.json: hosts_to_buy for the region/pool drops by one`);
  return lines.join('\n');
}
