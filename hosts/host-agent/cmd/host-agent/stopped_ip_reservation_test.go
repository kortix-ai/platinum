package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
)

// PRODUCTION, 2026-08-07 16:09:
//
//   sandbox.start  FAILED  resume sbx_…PN9VK: guest IP 10.42.1.15 is now held by
//                          sandbox sbx_…39KN1 on this host — refusing to double-allocate
//   sandbox.start  FAILED  (again)
//   sandbox.restore_from_backup  DONE (38s)
//
// The refusal is CORRECT — a duplicate guest IP is the 2026-08-05 outage, where
// DNS resolves but TCP dies and the user reads it as "no internet". The damage
// is what follows: the CP falls back to restoring the FILESYSTEM from a backup,
// so the box returns cold, ~40s instead of ~2s, and the guest RAM sitting in
// stop-snap is thrown away. The user silently loses everything in memory since
// their last backup — the entire point of a stateful stop.
//
// The cause is a gap between the two reservation paths. reserveIPsFromLiveCH
// scans /proc, so it only ever sees RUNNING VMs. A stopped sandbox has no
// process, so after any host-agent restart its address looks free and allocIP
// hands it to the next new sandbox. At the time this fired, 13 stopped
// sandboxes across all three prod hosts were sitting on addresses already held
// by running ones.

func writeStopMeta(t *testing.T, root, sandboxID, ip string) {
	t.Helper()
	dir := filepath.Join(root, "vms", sandboxID, "stop-snap")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(stopSnapMeta{IP: ip, Mac: "02:00:00:00:00:01", Tap: "tap0", Rootfs: "/x/rootfs.ext4"})
	if err := os.WriteFile(filepath.Join(dir, "stop-meta.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}
}

// withPool isolates the global IP pool + dataRoot for one test.
func withPool(t *testing.T, root string) {
	t.Helper()
	oldRoot := dataRoot
	dataRoot = root
	ipMu.Lock()
	old, oldOwner, oldLive := usedIPs, stoppedIPOwner, liveHeldIP
	oldClaims, oldClaimOf := stopClaims, stopClaimOf
	// stoppedIPOwner is as much of the pool's state as usedIPs — a leftover owner
	// entry is an exemption from the duplicate-IP refusal, so a test that inherits
	// one can pass while production would collide.
	usedIPs, stoppedIPOwner, liveHeldIP = map[int]bool{}, map[int]map[string]struct{}{}, map[int]struct{}{}
	stopClaims, stopClaimOf = map[int]map[string]struct{}{}, map[string]int{}
	ipMu.Unlock()
	t.Cleanup(func() {
		dataRoot = oldRoot
		ipMu.Lock()
		usedIPs, stoppedIPOwner, liveHeldIP = old, oldOwner, oldLive
		stopClaims, stopClaimOf = oldClaims, oldClaimOf
		ipMu.Unlock()
	})
}

func isReserved(ip string) bool {
	oct, ok := recovery.IPOct(ip)
	if !ok {
		return false
	}
	ipMu.Lock()
	defer ipMu.Unlock()
	return usedIPs[oct]
}

func TestUnarchiveRegistersItsStoppedAddressImmediately(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_unarchived", "10.42.1.178")
	jailDir := filepath.Join(root, "vms", "sbx_unarchived")

	if !reserveStoppedIPFromJail("sbx_unarchived", jailDir) {
		t.Fatal("a valid unarchived stop-snap must be registered without waiting for an agent restart")
	}
	if _, err := reclaimGuestIP("sbx_unarchived", "10.42.1.178"); err != nil {
		t.Fatalf("the unarchived owner must be able to reclaim its address: %v", err)
	}
}

func TestUnarchiveJoinsExistingStoppedClaimants(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_first", "10.42.1.14")
	writeStopMeta(t, root, "sbx_second", "10.42.1.14")

	if !reserveStoppedIPFromJail("sbx_first", filepath.Join(root, "vms", "sbx_first")) {
		t.Fatal("first stopped claimant was not registered")
	}
	if !reserveStoppedIPFromJail("sbx_second", filepath.Join(root, "vms", "sbx_second")) {
		t.Fatal("second stopped claimant must join the owner set")
	}
	idx, _ := recovery.IPOct("10.42.1.14")
	ipMu.Lock()
	owners := len(stoppedIPOwner[idx])
	ipMu.Unlock()
	if owners != 2 {
		t.Fatalf("want two stopped claimants, got %d", owners)
	}
}

func TestUnarchiveNeverConvertsALiveAllocationIntoOwnership(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_stale_archive", "10.42.1.188")
	idx, _ := recovery.IPOct("10.42.1.188")
	ipMu.Lock()
	usedIPs[idx] = true // live hypervisor or in-flight create: no stopped owners
	ipMu.Unlock()

	if reserveStoppedIPFromJail("sbx_stale_archive", filepath.Join(root, "vms", "sbx_stale_archive")) {
		t.Fatal("an occupied address must not become the archive's reservation")
	}
	if _, err := reclaimGuestIP("sbx_stale_archive", "10.42.1.188"); err == nil {
		t.Fatal("the stale archive must be refused while a live/in-flight guest owns the address")
	}
}

func TestUnarchiveCommandWiresTheReservationAfterExtraction(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	start := strings.Index(src, `case "sandbox.unarchive":`)
	if start < 0 {
		t.Fatal("could not locate sandbox.unarchive command block")
	}
	end := strings.Index(src[start:], `case "sandbox.backup":`)
	if end < 0 {
		t.Fatal("could not locate sandbox.unarchive command block")
	}
	block := src[start : start+end]
	// The extract runs under restoreTarArgs (user-facing speed since 2026-10-14:
	// best-effort, not idle) instead of a bare exec.Command("tar", …); the
	// reservation must still follow it.
	extract := strings.Index(block, `restoreTarArgs(archPath`)
	hold := strings.Index(block, `reserveStoppedIPFromJail(p.SandboxID, jailDir)`)
	if extract < 0 || hold < 0 || hold < extract {
		t.Fatal("sandbox.unarchive must register the stop-snap IP after successful extraction")
	}
}

func TestAStoppedSandboxKeepsItsAddressAcrossAnAgentRestart(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_stopped_one", "10.42.1.15")

	// Before: the pool has been rebuilt from live hypervisors only, so the
	// address of a stopped box looks free — this is the state a host roll leaves.
	if isReserved("10.42.1.15") {
		t.Fatal("precondition: the address should start unreserved")
	}

	reserveIPsFromStoppedSnaps()

	if !isReserved("10.42.1.15") {
		t.Fatal("a stopped sandbox's address must survive an agent restart, or its next start " +
			"silently downgrades to a cold restore-from-backup and the guest RAM is lost")
	}
}

func TestTheNewSandboxCannotBeGivenAStoppedBoxesAddress(t *testing.T) {
	// The end-to-end property, stated the way the user experiences it.
	root := t.TempDir()
	withPool(t, root)
	for i, id := range []string{"sbx_a", "sbx_b", "sbx_c"} {
		writeStopMeta(t, root, id, []string{"10.42.1.15", "10.42.1.16", "10.42.1.17"}[i])
	}
	reserveIPsFromStoppedSnaps()

	// Every subsequent allocation must avoid all three.
	taken := map[string]bool{}
	for i := 0; i < 20; i++ {
		_, ip, _, err := allocIP()
		if err != nil {
			break
		}
		taken[ip] = true
	}
	for _, held := range []string{"10.42.1.15", "10.42.1.16", "10.42.1.17"} {
		if taken[held] {
			t.Fatalf("allocIP handed out %s, which a stopped sandbox is still holding", held)
		}
	}
}

func TestAnArchivedOrDeletedBoxStopsHoldingItsAddress(t *testing.T) {
	// The jaildir IS the ownership record: archive and delete both rm -rf it, so
	// a box that can never resume releases its address automatically. Without
	// this the /24 would fill with boxes that no longer exist.
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_gone", "10.42.1.15")
	reserveIPsFromStoppedSnaps()
	if !isReserved("10.42.1.15") {
		t.Fatal("held while the jaildir exists")
	}

	// A SECOND box that stays. Reserving must be keyed to the directory actually
	// walked: with only one box present, a hardcoded path would pass this test.
	writeStopMeta(t, root, "sbx_stays", "10.42.1.16")

	withPool(t, root) // fresh pool = the next agent restart
	if err := os.RemoveAll(filepath.Join(root, "vms", "sbx_gone")); err != nil {
		t.Fatal(err)
	}
	reserveIPsFromStoppedSnaps()
	if isReserved("10.42.1.15") {
		t.Fatal("an archived/deleted box must NOT keep holding its address — the pool would leak")
	}
	if !isReserved("10.42.1.16") {
		t.Fatal("the box that REMAINS must still hold its address")
	}
}

func TestMalformedOrMissingMetaIsSkippedNotFatal(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_good", "10.42.1.20")

	bad := filepath.Join(root, "vms", "sbx_bad", "stop-snap")
	_ = os.MkdirAll(bad, 0o755)
	_ = os.WriteFile(filepath.Join(bad, "stop-meta.json"), []byte("{not json"), 0o644)

	noIP := filepath.Join(root, "vms", "sbx_noip", "stop-snap")
	_ = os.MkdirAll(noIP, 0o755)
	_ = os.WriteFile(filepath.Join(noIP, "stop-meta.json"), []byte(`{"mac":"02:00:00:00:00:09"}`), 0o644)

	// A running VM has no stop-meta at all; it must be ignored here (the live-CH
	// scan owns it) without derailing the walk.
	_ = os.MkdirAll(filepath.Join(root, "vms", "sbx_running"), 0o755)

	reserveIPsFromStoppedSnaps() // must not panic

	if !isReserved("10.42.1.20") {
		t.Fatal("one unparseable neighbour must not stop the others being reserved")
	}
}

func TestMissingVmsDirIsNotFatal(t *testing.T) {
	withPool(t, filepath.Join(t.TempDir(), "does-not-exist"))
	reserveIPsFromStoppedSnaps() // a fresh host: no vms dir yet
}

func TestRecoveryReservesStoppedBoxesToo(t *testing.T) {
	// Ordering is load-bearing: both reservations must happen BEFORE anything
	// can call allocIP, exactly as the live-CH comment already demands.
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	rec := s[indexOfOrFail(t, s, "func recoverRunningVMs() {"):]
	live := indexOfOrFail(t, rec, "reserveIPsFromLiveCH()")
	stopped := indexOfOrFail(t, rec, "reserveIPsFromStoppedSnaps()")
	entries := indexOfOrFail(t, rec, "os.ReadDir(filepath.Join(dataRoot, \"vms\"))")
	if !(live < entries && stopped < entries) {
		t.Fatal("both IP reservations must run before recovery walks the vms dir")
	}
	// `defer reserveIPsFromStoppedSnaps()` at the top of the function READS as
	// early but RUNS last — after everything that can call allocIP. It would
	// satisfy a naive ordering check while restoring the bug exactly.
	if indexOf(rec[:stopped], "defer ") >= 0 && indexOf(rec[max0(stopped-16):stopped], "defer ") >= 0 {
		t.Fatal("the reservation must not be deferred — a deferred call runs AFTER allocIP could")
	}
}

func max0(n int) int {
	if n < 0 {
		return 0
	}
	return n
}

func indexOfOrFail(t *testing.T, hay, needle string) int {
	t.Helper()
	i := len(hay)
	if j := indexOf(hay, needle); j >= 0 {
		return j
	}
	t.Fatalf("not found: %q", needle)
	return i
}

func indexOf(hay, needle string) int {
	for i := 0; i+len(needle) <= len(hay); i++ {
		if hay[i:i+len(needle)] == needle {
			return i
		}
	}
	return -1
}

// PRODUCTION REGRESSION, 2026-08-07 20:38 — introduced by the reservation above,
// within an hour of the first roll that carried it:
//
//	[failed_start] resume sbx_01KZE9S47S19PKY677V4RT9R8G: guest IP 10.42.1.26 is
//	already reserved on this host (live hypervisor or in-flight allocation)
//	— refusing to double-allocate
//
// Reserving the address made it look occupied by NOBODY: a stopped sandbox is
// not in the `vms` map, so reclaimGuestIP's `self` check could not recognise it,
// and the box was refused its OWN address. That breaks the exact resume the
// reservation exists to protect — strictly worse than the bug it fixed, and it
// would have hit every stopped sandbox on the fleet.
func TestTheOwnerCanReclaimItsOwnReservedAddress(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_owner", "10.42.1.26")
	reserveIPsFromStoppedSnaps()
	if !isReserved("10.42.1.26") {
		t.Fatal("precondition: the address must be held for it")
	}

	idx, err := reclaimGuestIP("sbx_owner", "10.42.1.26")
	if err != nil {
		t.Fatalf("the owner must be able to reclaim its own address, got: %v", err)
	}
	if idx < 0 {
		t.Fatal("reclaim returned no index")
	}
	if !isReserved("10.42.1.26") {
		t.Fatal("and it stays reserved — now by the running VM")
	}
}

func TestAStrangerStillCannotTakeIt(t *testing.T) {
	// The refusal must survive: a duplicate guest IP is the 2026-08-05 outage.
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_owner", "10.42.1.26")
	reserveIPsFromStoppedSnaps()

	if _, err := reclaimGuestIP("sbx_someone_else", "10.42.1.26"); err == nil {
		t.Fatal("a different sandbox must NOT be able to claim a held address")
	}
}

func TestReclaimIsSingleUse(t *testing.T) {
	// Once the owner has it, the ownership record is gone: a second sandbox
	// arriving later must hit the normal refusal, not inherit the exemption.
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_owner", "10.42.1.26")
	reserveIPsFromStoppedSnaps()

	if _, err := reclaimGuestIP("sbx_owner", "10.42.1.26"); err != nil {
		t.Fatalf("owner reclaim failed: %v", err)
	}
	if _, err := reclaimGuestIP("sbx_other", "10.42.1.26"); err == nil {
		t.Fatal("the exemption must not outlive the reclaim")
	}
}

// PROD, 2026-08-07: NINE stopped sandboxes on one host carried 10.42.1.14 in
// their stop-meta. An address is reused over a host's lifetime, so that is
// ordinary — but the first version of stoppedIPOwner kept ONE owner per
// address, so the last directory walked won and the other eight were refused
// their own address. Same regression as the anonymous reservation, just
// narrower, and it kept sbx_01KZE85GET7ZH4HT6HWN4NS6Z2 stuck in failed-start.
func TestEveryClaimantOfAReusedAddressCanReclaimIt(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	for _, id := range []string{"sbx_first", "sbx_second", "sbx_third"} {
		writeStopMeta(t, root, id, "10.42.1.14")
	}
	reserveIPsFromStoppedSnaps()

	// Whichever resumes first gets it — not merely whichever was walked last.
	if _, err := reclaimGuestIP("sbx_first", "10.42.1.14"); err != nil {
		t.Fatalf("a claimant that is not the last-walked must still reclaim: %v", err)
	}
}

func TestOnceTakenTheSiblingsAreRefused(t *testing.T) {
	// Only one of them can have it. After the winner takes it the address is
	// genuinely in use, so the rest must hit the normal refusal — the CP then
	// re-places them, which preserves their memory image on another host.
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_winner", "10.42.1.14")
	writeStopMeta(t, root, "sbx_loser", "10.42.1.14")
	reserveIPsFromStoppedSnaps()

	if _, err := reclaimGuestIP("sbx_winner", "10.42.1.14"); err != nil {
		t.Fatalf("winner: %v", err)
	}
	if _, err := reclaimGuestIP("sbx_loser", "10.42.1.14"); err == nil {
		t.Fatal("a sibling must NOT collide with the VM now using the address")
	}
}
