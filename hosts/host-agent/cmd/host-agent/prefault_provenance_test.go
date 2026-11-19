package main

// Memory provenance must be reset by whoever cold-boots, not by whoever
// remembers to.
//
// `jailDir/resumed-ondemand` means "this session's guest RAM is demand-paged out
// of a snapshot file, so a snapshot taken now would be INCOMPLETE". pauseAndSave
// reads it as the trigger for its prefault gate: wait for CH to print
// "UFFD handler: prefault done", and if that never arrives inside the budget,
// throw the guest's RAM away rather than write a torn memory image.
//
// The marker is keyed on jailDir, and a cold boot REUSES the jailDir. So a cold
// boot that does not clear it inherits the previous session's provenance and
// arms a gate against a VM that can never satisfy it — a cold-booted guest has
// no UFFD handler and emits no such line, ever.
//
// MEASURED on prod 2026-08-20, sbx_01M0G4HXCM32BX5R1GPYZDYC1H on ams-1:
//
//	21:41:16  resumed from stop-snap        → marker written
//	21:42:32  sandbox.restore_from_backup   → cold boot, cleared nothing
//	21:43:09  started (pid=2173821)
//	21:45:19  sandbox.stop                  → gate sees the stale marker
//	21:48:04  prefault NOT confirmed after 2m45s → DATA LOSS, RAM discarded
//
// Every other stop on that host that day sat behind a real ondemand resume and
// drained in 0ms. The only one that hit the gate was the one behind a cold boot.
//
// loadAndResume's disk-only branch DID clear it; restore_from_backup did not,
// and nothing would have made the next cold-boot path remember either. That is
// the bug this test exists to prevent recurring: the invariant now has exactly
// one owner — startVM, the cold-boot primitive every such path goes through.

import (
	"strings"
	"testing"
)

// The cold-boot primitive must reset provenance BEFORE it launches CH. After
// would still be a window in which a crash leaves a cold VM wearing an ondemand
// marker, which is the exact state that discards RAM.
func TestStartVMResetsOndemandProvenanceBeforeLaunchingCH(t *testing.T) {
	body := funcBody(t, readSource(t, "main.go"), "func startVMAt(")

	clear := strings.Index(body, "os.Remove(ondemandMarkerPath(jailDir))")
	if clear < 0 {
		t.Fatal("startVM does not clear the resumed-ondemand marker. It is the cold-boot " +
			"primitive for every path — create, disk-only resume, restore_from_backup, build " +
			"rollback, snapshot restore, boottest — and a cold boot reuses the jailDir. Without " +
			"this, a stop behind a cold boot waits out the whole prefault budget and DISCARDS " +
			"THE GUEST'S RAM (prod 2026-08-20, sbx_01M0G4HXCM32BX5R1GPYZDYC1H).")
	}
	launch := strings.Index(body, "startCH(")
	if launch < 0 {
		t.Fatal("startVM no longer calls startCH — this test's ordering check is stale")
	}
	if clear > launch {
		t.Fatalf("startVM clears the ondemand marker AFTER startCH (clear@%d launch@%d). "+
			"Reset provenance before the VM exists, or a crash in between leaves a cold-booted "+
			"guest wearing an ondemand marker — the state that throws its RAM away on stop.", clear, launch)
	}
}

// The other half of the same invariant: the one path that genuinely demand-pages
// its RAM must still say so. A fix that stopped the marker ever being written
// would make this test's sibling pass and silently disable the gate.
func TestOndemandResumeStillRecordsItsProvenance(t *testing.T) {
	src := readSource(t, "pause.go")
	body := funcBody(t, src, "func loadAndResumeLocked(")
	// The restore argument is built by resumeRestoreArg (#3214: paused or not),
	// so the ondemand mode is checked where it is written, in both of its forms.
	ondemand := strings.Contains(body, "memory_restore_mode=ondemand")
	if !ondemand && strings.Contains(body, "resumeRestoreArg(") {
		arg := funcBody(t, src, "func resumeRestoreArg(")
		ondemand = strings.Count(arg, "memory_restore_mode=ondemand") == 2
	}
	if !ondemand {
		t.Fatal("loadAndResume no longer restores with memory_restore_mode=ondemand — stale test")
	}
	if !strings.Contains(body, "os.WriteFile(ondemandMarkerPath(jailDir)") {
		t.Fatal("loadAndResume restores with memory_restore_mode=ondemand but does not write the " +
			"resumed-ondemand marker. Its RAM is demand-paged; without the marker pauseAndSave " +
			"skips the prefault gate and writes a TORN memory snapshot.")
	}
}

// Nothing but the ondemand resume may write the marker, and only cold-boot
// paths may clear it. Enumerated so a new writer has to come here and justify
// itself rather than quietly arming the gate on a VM that cannot satisfy it.
func TestOndemandMarkerHasOneWriter(t *testing.T) {
	writers := 0
	for _, f := range []string{"main.go", "pause.go", "snapshot.go"} {
		writers += strings.Count(readSource(t, f), "os.WriteFile(ondemandMarkerPath(")
	}
	if writers != 1 {
		t.Fatalf("expected exactly one writer of the resumed-ondemand marker (loadAndResume's "+
			"ondemand restore), found %d. Every writer arms pauseAndSave's prefault gate, and a "+
			"gate armed on a VM with no UFFD handler discards that guest's RAM.", writers)
	}
}
