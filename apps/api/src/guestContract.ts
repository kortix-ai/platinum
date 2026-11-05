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
export const GUEST_CONTRACT = 5;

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
 *  it with the next real GUEST_CONTRACT bump. */
export const GUEST_CONTRACT_SCRIPT_SHA256 = '6377342edcf34c34883bb50049bbeb6806071c634532e5942e3518ca39378eb6';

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
