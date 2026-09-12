package main

// Build-time boot-test gate.
//
// STRUCTURAL GUARANTEE that a template which builds but does NOT boot can never
// be served to a user.
//
// THE HOLE THIS CLOSES: before this gate, a template was marked `ready` the
// instant buildTemplateFrom{Image,Spec,Context} finished writing rootfs.ext4 to
// disk. "built" ≠ "boots": the build path only stat()'d the rootfs file, it
// never launched a VM from it. So a rootfs that mkfs'd fine but whose guest
// can't bring up vsock (missing/mismatched kernel modules, a broken pt-init, a
// truncated invm-agent, a corrupt fs that e2fsck-passes but kernel-panics at
// init) would still be marked ready — and every spawn from it flips to
// failed-start with "guest not ready after 30s". The user sees a template that
// "works" in the dashboard but never starts. This gate makes ready mean bootable.
//
// HOW: after a build succeeds, spin a THROWAWAY VM from the just-built rootfs
// using the EXACT boot path a real session uses (startVM → waitForGuestReady),
// then tear it down (stopVM). PASS → the build result is returned normally and
// the CP marks the template ready. FAIL → we return an error, so the CP marks
// the template failed-build (NOT ready) and it is never handed to a spawn.
//
// TRANSIENT-CONTENTION SAFETY: a healthy template can miss the readiness
// deadline once if the host is momentarily slammed (a build storm, a backup
// zstd, a spawn burst) — that is the very contention class the ionice fix in
// buildio.go targets, but we must not let a residual spike FALSE-FAIL a good
// build and quarantine a template that is actually fine. So the boot test
// RETRIES: up to bootTestAttempts full boot cycles, and only declares the
// template broken if EVERY attempt fails to reach guest-ready. A genuinely
// dead guest fails all attempts (its rootfs is broken regardless of load); an
// alive-but-momentarily-starved guest passes on a later attempt. This mirrors
// the retry rationale already baked into waitForGuestReady itself.
//
// COST: one reflink-clone (O(1) on reflink XFS) + one ~2-4s boot + teardown per
// build, done once at build time, off the user's spawn path entirely. Reuses
// the existing launch + readiness + teardown code — no parallel boot path to
// drift from production.
//
// FAITHFULNESS (2026-07-07): the canary now boots WITH virtiofsd + --fs attached
// and a real disk grow, EXACTLY like a production spawn — it no longer sets
// skipVirtiofsForSandbox or diskGb=0. The stripped-down variant gave FALSE
// CONFIDENCE: it passed templates whose real (fs-attached) spawns failed, because
// it never exercised the virtio-fs vhost-user handshake that gates CH's --vsock
// bind — the very path the virtiofsd-starvation failure lives on. Making the
// canary faithful is only SAFE once virtiofsd is CPU-protected (launchVirtiofsd →
// pt-vms.slice) and builds are CPU-capped (pt-builds.slice); without those two
// fixes a build storm would false-fail this now-fs-attached canary. The three
// ship together for exactly this reason.

import (
	"fmt"
	"log"
	"math/rand"
	"path/filepath"
	"time"
)

// bootTestAttempts is how many independent boot cycles a freshly-built template
// gets to reach guest-ready before we declare it un-bootable. 3 (not 1) so a
// single transient-contention starvation (the class buildio.go's ionice targets
// but can't fully eliminate under an extreme storm) can't false-fail a healthy
// build; a truly broken rootfs fails all 3 regardless of host load.
const bootTestAttempts = 3

// bootTestCPU / bootTestRamMb are the modest spec the canary boots with. The
// boot test only exercises kernel + rootfs + pt-init + invm-agent vsock
// bring-up — none of which scale with the spec — so a small VM is sufficient
// and cheap. 2 vCPU / 2 GiB comfortably boots every template image we ship
// (kortix, suna, base debian/ubuntu/alpine).
//
// bootTestDiskGb is a small NON-ZERO disk so the canary also walks startVM's
// truncate+e2fsck+resize2fs grow path (a real create always grows to disk_gb),
// making the gate faithful to the production boot sequence rather than a
// stripped-down subset. Small (8 GiB) so the O(fs-metadata) resize stays cheap
// while still being a real grow.
const (
	bootTestCPU    = 2
	bootTestRamMb  = 2048
	bootTestDiskGb = 8
)

// canonicalKernelPath is where get-vmlinux.sh stages the guest kernel and where
// every real spawn's kernelPath resolves to. The build command payload doesn't
// carry a kernelPath, so the boot test uses this canonical location — the same
// one main.go's self-test (line ~714) hard-codes.
func canonicalKernelPath() string {
	return filepath.Join(dataRoot, "templates", "_kernel", "vmlinux")
}

// bootTestTemplate boots a throwaway VM from a freshly-built template rootfs to
// prove the guest actually comes up, then tears it down. Returns nil if the
// guest reached vsock-ready within the deadline on any attempt; a descriptive
// error (safe to surface to the user as the build failure reason) otherwise.
//
// It is deliberately built on the SAME startVM/waitForGuestReady/stopVM triad a
// real sandbox.create uses, so "passes the boot test" is byte-for-byte the same
// condition as "a user's spawn would come up".
func bootTestTemplate(templateID, rootfsPath string) error {
	kernelPath := canonicalKernelPath()

	var lastErr error
	for attempt := 1; attempt <= bootTestAttempts; attempt++ {
		// Synthetic sandbox ID: namespaced ("boottest-") so it can never collide
		// with a real sandbox in the vms map (real IDs are "sbx_…"), and no CP
		// reconciler will ever touch it (it isn't a row in the sandboxes table).
		//
		// MUST BE SHORT. Now that the canary boots WITH virtiofsd (faithful path),
		// the virtiofsd unix socket lives at
		//   <dataRoot>/vms/<sbxID>/virtiofs-<19-digit-nanos>.sock
		// and unix sun_path is capped at 108 bytes. The old ID embedded the full
		// templateID + a nanosecond stamp → a 118-char socket path that silently
		// failed to bind (EADDRINUSE/ENAMETOOLONG), so virtiofsd never came up and
		// the canary quietly fell back to no-share — defeating the whole point of
		// the faithful gate. A compact random suffix keeps uniqueness (per-attempt,
		// collision-safe against concurrent builds) while leaving ample sun_path
		// budget. templateID is still in every boot-test LOG line for forensics.
		sbxID := fmt.Sprintf("boottest-%08x%d", rand.Uint32(), attempt)

		// FAITHFUL PATH: boot WITH virtiofsd + --fs attached (do NOT set
		// skipVirtiofsForSandbox) so the canary exercises the virtio-fs vhost-user
		// handshake that gates CH's --vsock bind — the exact path a real spawn takes
		// and the one the virtiofsd-starvation failure lives on. A canary that
		// skipped the share passed templates whose fs-attached spawns failed.
		cid := allocBootTestCid()
		t0 := time.Now()
		_, err := startVM(sbxID, bootTestCPU, bootTestRamMb, 0 /*gpus*/, bootTestDiskGb, kernelPath, rootfsPath, cid, nil, nil /*egress: a throwaway boot probe, never on the bridge for a tenant*/)
		if err != nil {
			// startVM failing outright (clone/tap/CH-start error) is usually
			// environmental, not the rootfs — but still a failure to boot. Clean
			// up any partial state and retry.
			stopVM(sbxID)
			lastErr = fmt.Errorf("boot-test attempt %d/%d: startVM: %w", attempt, bootTestAttempts, err)
			log.Printf("[boot-test] template=%s attempt %d/%d startVM failed: %v", templateID, attempt, bootTestAttempts, err)
			continue
		}

		ready := waitForGuestReady(sbxID, guestReadyTimeout())
		bootMs := time.Since(t0).Milliseconds()
		stopVM(sbxID) // ALWAYS tear the canary down — pass or fail.

		if ready {
			log.Printf("[boot-test] template=%s PASS (attempt %d/%d, boot=%dms)", templateID, attempt, bootTestAttempts, bootMs)
			return nil
		}
		lastErr = fmt.Errorf("guest did not reach vsock-ready within %s (attempt %d/%d)", guestReadyTimeout(), attempt, bootTestAttempts)
		log.Printf("[boot-test] template=%s attempt %d/%d FAILED to reach guest-ready in %dms — will %s",
			templateID, attempt, bootTestAttempts, bootMs,
			map[bool]string{true: "retry", false: "give up"}[attempt < bootTestAttempts])
	}

	return fmt.Errorf("template failed boot test after %d attempts: %v", bootTestAttempts, lastErr)
}

// gateBuildOnBootTest is the wiring the three template.build_from_* handlers
// call after a build succeeds. It boot-tests the rootfs and returns:
//
//	proceed == true   → template booted; caller uploads to CAS + returns ready.
//	proceed == false  → template did NOT boot; caller must set errMsg=failReason
//	                    (so the CP marks it failed-build, NOT ready) and MUST NOT
//	                    chunk-upload it (a broken template must not enter CAS where
//	                    another host could spawn it).
//
// buildLogs is the existing build output, appended with the boot-test verdict so
// the failure reason is visible in GET /v1/templates.
func gateBuildOnBootTest(templateID, rootfsPath, buildLogs string) (proceed bool, failReason, logs string) {
	if err := bootTestTemplate(templateID, rootfsPath); err != nil {
		reason := "template built but failed boot test: " + err.Error()
		log.Printf("[boot-test] template=%s QUARANTINED (not ready): %v", templateID, err)
		// Surface to Better Stack — a template that builds but won't boot is a real
		// failure the customer sees as "build failed". Journal-only before (2026-07-23);
		// a spike here means launches are broken host-wide (e.g. the MemoryOOMGroup CH-death).
		captureErr(fmt.Errorf("template %s failed boot test — quarantined: %w", templateID, err),
			"boot-test", map[string]string{"host": hostID, "template": templateID})
		return false, reason, buildLogs + "\n\n[boot-test] FAILED: " + err.Error() + "\n"
	}
	return true, "", buildLogs + "\n\n[boot-test] PASSED — template boots and the in-VM agent came up.\n"
}

// allocBootTestCid picks a vsock CID for a boot-test canary. startVM already
// rejects a CID already in use by a tracked VM, so we just pick a high random
// CID (well away from the CP's own random range collisions are astronomically
// unlikely, and startVM is the authority) and let startVM be the guard. Kept in
// a high 8-DIGIT band, clear of the CP's low CIDs ([100,1000100)), so the derived
// pt-tap-<cid> name fits the 15-char IFNAMSIZ — a 10-digit cid (the old
// 0x40000000 range) overflows it → setupTAP fails → the boot test spuriously fails.
func allocBootTestCid() uint32 {
	return 10000000 + uint32(rand.Int31n(89999999))
}
