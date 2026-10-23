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
export const GUEST_CONTRACT = 1;

/** sha256 of infra/scripts/template-from-docker.sh that GUEST_CONTRACT covers.
 *  Digest-only bump 2026-10-23: the build chroot now gets a synthetic /dev
 *  instead of a bind of the host's (security hardening). That is entirely
 *  build-host-side — the final rootfs /dev is empty before and after, and the
 *  installed package set is unchanged — so nothing new lands in a guest and
 *  GUEST_CONTRACT does not move. */
export const GUEST_CONTRACT_SCRIPT_SHA256 = 'b8abd2add10f67f0fc3e710578640a24618ec9cdb27b110adfc136650ed00a04';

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
