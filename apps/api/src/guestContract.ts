// The guest contract: what a template build bakes into every guest that the
// host cannot swap at boot.
//
// A template's rootfs carries the in-VM agent and pt-init it was BUILT with.
// Two mechanisms move a guest onto newer ones:
//
//   - the agent: PT_PLATFORM_AGENT=1 on a host boots every guest through an
//     initramfs whose /init is the host's current agent (host-agent
//     platform_boot.go). Nothing to rebuild.
//   - pt-init and everything else template-from-docker.sh writes into the
//     image (env files, sysctl.d, the entrypoint's signal dispositions): only a
//     rebuild delivers those.
//
// Default templates are the gap. A create that names no template (or names
// `pt-base`) resolves to a per-org `inline-<spec hash>` build, and that cache is
// keyed by the image spec alone, so it never rebuilds: a guest fix merged today
// reached every Kortix project template within days (they rebuild constantly)
// and no default template ever (giga eval, 2026-10-16: ^C, HOME and snapshot
// scrub still broken on Dev's default template hours after the fixes merged).
//
// With templates.inline_guest_contract on, the contract number joins the cache
// key. A bump makes the next create find no current build: it is served the
// previous ready build at once while the new one builds in the background
// (templates.ts resolveImageSpecToTemplate), so nobody waits a build for it.
//
// The browser templates' names carry the number too (browsers/image.ts recipeHash).
//
// BUMP GUEST_CONTRACT whenever template-from-docker.sh changes what lands in a
// guest. The guard test (guestContract.test.ts) fails when the script's bytes
// change and GUEST_CONTRACT_SCRIPT_SHA256 was not updated alongside: update the
// digest, and bump the number unless the change cannot affect a guest.
//
// 2 (2026-10-28, #2137): pt-init builds /tmp in the background and waits for it
// just before invm-agent starts, so the /tmp mkfs no longer sits on the boot path.
// 3 (2026-10-29): the rootfs keeps the file capabilities its image ships
// (security.capability: ping's cap_net_raw, newuidmap/newgidmap's
// cap_setuid/cap_setgid), so a non-root user can ping and map a user namespace.
// 4 (2026-11-04): /tmp is mounted without discard and trimmed hourly. Its
// discards reached / as punch holes that skip freeze protection, writing into
// / while vold held it frozen for a commit (prod main2, ext4 WARNING).
// 5 (2026-11-05): pt-init prefetches the in-VM agent during guest preparation;
// rebuild default templates so they receive the updated boot path.
// 6 (2026-11-21, #3497 + #3560): pt-init no longer exports the image's own
// /etc/environment when there is no create-time env. On Ubuntu images it put
// literal quotes into PATH and replaced the image's ENV PATH. The build also
// creates the image's WORKDIR, which buildah could leave out, and keeps what the
// image ships in /tmp for pt-init to copy into the fresh /tmp, and HOME is root's
// home even when the image's own /etc/environment names one (#3560). This rebuilds
// default templates so they get all four. Merged after every prod host ran the
// template-from-docker.sh carrying both (Production roll 44863286187, 5435fe12a,
// 8/8 hosts), so the rebuild cannot bake the old one.
// 7 (2027-01-02): the guest programs and the script's changes since 6, in one rebuild.
//   - invm-agent and pt-ka hold about 110 MB less of a guest's memory (#4786).
//   - a terminal ends with its shell and opens in its caller's size (#5568).
//   - an image's program starts when its user has no group of its own name (#5270).
//   - the changes noted below as "digest only" that reach a guest.
// The first two are the host's binaries: a host without them builds 7 with the old
// ones, and nothing rebuilds that. Merge only once every host runs all of them.
export const GUEST_CONTRACT = 7;

/** sha256 of infra/scripts/template-from-docker.sh that GUEST_CONTRACT covers.
 *  Digest-only bump 2026-10-23: the build chroot now gets a synthetic /dev
 *  instead of a bind of the host's (security hardening). That is entirely
 *  build-host-side — the final rootfs /dev is empty before and after, and the
 *  installed package set is unchanged — so nothing new lands in a guest and
 *  GUEST_CONTRACT does not move.
 *  Digest-only bump 2026-10-29: --userns (PT_BUILD_USERNS=1) runs that chroot in
 *  a user and PID namespace through an idmapped bind. Off it is unchanged; on,
 *  the built rootfs is identical in owner, group, mode and type for every entry
 *  (measured on Dev against node:22, debian:12 and fedora:40), so
 *  GUEST_CONTRACT does not move.
 *  Digest-only bump 2026-10-29: --rootless (PT_BUILD_ROOTLESS=1) exports a
 *  rootless `podman build`'s image from pt-builder's store. Off every podman
 *  call is unchanged; on, the built rootfs is identical in owner, group, mode
 *  and type for every entry (measured on Dev against alpine:3.20, debian:12,
 *  ubuntu:24.04, node:22 and a multi-stage build), so GUEST_CONTRACT does not
 *  move.
 *  Digest-only bump 2026-10-31 (#2367): pt-init skips the .ko of a driver the
 *  kernel already has and reads three files without forking, 16 ms per boot.
 *  It does reach a guest, but it is a speed-up, not a fix, and with
 *  templates.inline_guest_contract on a bump rebuilds every org's default
 *  template. Named templates get it on their next build; default templates get
 *  it with the next real GUEST_CONTRACT bump.
 *  Digest-only bump 2026-11-10: pt-init reads the env files in one read
 *  instead of a dash `read` per byte; it exports exactly what it did before
 *  (infra/test/pt-init-env-export.test.sh). A speed-up for big envs (Kortix's
 *  ~196 KB: guest ready 600 vs 386 ms), which rebuild their named templates
 *  constantly; a default template carries a small env. */
/* 2026-11-11 (no GUEST_CONTRACT bump): host-side writes into the rootfs
 *  resolve in-root and chroot runs get `env -i` (the audit's tenant-to-host
 *  fixes). A well-formed image builds the same rootfs: in-root links are
 *  followed as before, so guests are unchanged and default templates need
 *  no rebuild. */
/* 2026-11-15 (no GUEST_CONTRACT bump): the image's own module tree for the
 *  guest kernel is kept again (only links planted where the copy writes are
 *  dropped), dnah-init is linked beside pt-init, and a vanished rootfs process
 *  no longer fails the build. The rootfs a well-formed image builds is main's. */
/* 2026-11-16 (no GUEST_CONTRACT bump): rfs_w replaces a device node, FIFO or
 *  socket the image left at a path the build writes, instead of opening it as
 *  host root. Such an image used to hang or write into a host device; every
 *  other image's rootfs is byte-identical. */
/* 2026-11-16 (digest only; GUEST_CONTRACT 6 followed): pt-init exports
 *  /etc/environment only when it wrote the create-time env there this boot.
 *  With no create-time env it exported the image's own pam_env file, so on
 *  Ubuntu images every command got a PATH with literal quotes that replaced
 *  the image's ENV PATH (infra/test/pt-init-image-environment.test.sh). And
 *  the build creates the image's WORKDIR in the rootfs, which a final
 *  `WORKDIR /app` with no later step left out (pt-image-workdir.test.sh). And
 *  what the image ships in /tmp, hidden by pt-init's fresh /tmp mount, is
 *  kept at build and copied in at boot (pt-image-tmp.test.sh). pt-home and the
 *  agent's HOME check no longer read the image's own /etc/environment, which
 *  pt-init stopped exporting (guest-init-signals-home.test.sh).
 *  Guest fixes, but the bump waits: prod hosts get this script by a manual
 *  deploy-hosts dispatch, and a default template rebuilt for a new contract on
 *  a host still running the old script would bake the old pt-init under the
 *  new number, where nothing rebuilds it. Bump once prod hosts run it. */
/* 2026-12-03 (no GUEST_CONTRACT bump, #3971): the build log shows an explicit
 *  entrypoint's first 200 characters and its length instead of all of it (a global
 *  template's may be 64 KiB). Nothing that reaches a guest changes. */
/* 2026-11-29 (digest only, #3857): /etc/resolv.conf gains `options timeout:1
 *  attempts:3`, so a lost DNS reply costs a lookup ~1 s instead of glibc's
 *  default 5 s (2 of 3,194 fresh API calls from a prod sandbox stalled 5.03 s
 *  in name lookup). It reaches a guest, but it trims a rare tail, not a fix
 *  worth rebuilding every org's default template: named templates get it on
 *  their next build, default templates with the next real GUEST_CONTRACT bump. */
/* 2026-12-21 (digest only): pt-init's GPU hook says in /dev/pt-gpu whether the
 *  driver is ready. Only a guest with an NVIDIA GPU runs it, and no default
 *  template carries a driver. */
/* 2026-12-21 (digest only, #4758): the build writes the image's WORKDIR to
 *  /etc/pt-app-workdir, when it names one. Only an app's release command reads
 *  it (apps/releaseCmd.ts), and an image without the file is read by its
 *  /sbin/pt-app, which has always named the same folder. Nothing at boot
 *  changes, and no default template runs a release command. */
/* 2026-12-27 (digest only): /sbin/pt-app waits for the volumes a VM names in
 *  PT_APP_AFTER before it starts the program, and the build links pt-vol, which
 *  the agent itself links just after it first starts. Only an app's VM will name
 *  any. Without them the program starts as before
 *  (infra/test/pt-app-volumes-first.test.sh), and no default template runs an app. */
/* 2026-12-29 (digest only): --store and --keep-free-mb say where a build's image and
 *  scratch are and how much disk must stay free. Nothing that reaches a guest changes. */
export const GUEST_CONTRACT_SCRIPT_SHA256 = 'd1e6a2914034894ea59511000fa2322d453e39cc5e5775adb934627a4a01b38f';

/** The cache-key component a contract adds to an inline template's spec hash. */
export function contractedSpecHash(specHash: string, contract: number): string {
  return `${specHash}-g${contract}`;
}

/** Spec hashes an inline template may be cached under for contracts BEFORE
 *  `contract`, newest first, ending with the pre-contract (bare) hash. These
 *  are what a create may be served while the current build is still running. */
export function previousSpecHashes(specHash: string, contract: number): string[] {
  const out: string[] = [];
  for (let k = contract - 1; k >= 1; k--) out.push(contractedSpecHash(specHash, k));
  out.push(specHash);
  return out;
}
