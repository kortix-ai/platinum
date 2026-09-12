package main

// A secret scrub that can fail silently is not a secret scrub.
//
// snapshotVM takes clearTmp / clearSSHKeys / scrubEnv and sends them to the
// guest before the pause, so the cleared state lands in the memory image too.
// The call was `_ = guestSendRaw(...)`. If the guest never received it — a busy
// agent, a 5s deadline, a wedged vsock — the snapshot was captured anyway and
// CONTAINS the material the caller asked to remove, while looking exactly like
// one that was scrubbed.
//
// A snapshot is not a leaf. It becomes a template, and a template is forked into
// every sandbox built from it, so one missed scrub is copied forward
// indefinitely. That asymmetry is why this path refuses instead of recording:
// the caller can retry a snapshot; a leaked key cannot be un-leaked.
//
// Found while hardening after the 2026-08-15 ext4 incident, whose own root
// cause was the same shape one file over — `_ = guestSendRaw(..., prep_snapshot)`
// in the backup, which made the report's "does not prove that the guest
// prep_snapshot call succeeded" permanently unanswerable.
//
// THE CLASS, fifth instance this week: a mechanism whose failure is
// indistinguishable from its success. #667 e2fsck behind `if diskGb > 0`; #668
// a capability retracted by an omitted field; #673 a stand-down set above the
// handover that killed it; #676 the backup's discarded flush. Every one looked
// healthy in the logs.
//
// Run this file on its own (CI: go test -run).

import (
	"os"
	"strings"
	"testing"
)

func snapshotScrubSrc(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	src := code.String()
	i := strings.Index(src, "func snapshotVM(")
	if i < 0 {
		t.Fatal("snapshotVM is gone from snapshot.go")
	}
	// Bound to snapshotVM. guestSendRaw appears elsewhere in this file for
	// genuinely best-effort reasons (a duplicate re-probe inside a retry loop,
	// and prepGuestForSnapshot's KSM dedup hint) and those must NOT be dragged
	// into these assertions.
	end := strings.Index(src[i:], "\nfunc ")
	if end < 0 {
		return src[i:]
	}
	rest := src[i+1:]
	next := strings.Index(rest, "\nfunc ")
	if next < 0 {
		t.Fatal("could not bound snapshotVM")
	}
	return src[i : i+1+next]
}

func TestTheSecretScrubErrorIsNotDISCARDED(t *testing.T) {
	src := snapshotScrubSrc(t)
	if strings.Contains(src, "_ = guestSendRaw(sandboxID, body,") {
		t.Fatal("the secret-scrub error is discarded again — a failed scrub produces a snapshot that STILL " +
			"CONTAINS the tmp files, SSH keys or env the caller asked to remove, and it is indistinguishable " +
			"from a scrubbed one")
	}
	if !strings.Contains(src, "if serr := guestSendRaw(sandboxID, body,") {
		t.Fatal("the secret-scrub result is no longer inspected")
	}
}

func TestAFailedScrubREFUSESTheSnapshot(t *testing.T) {
	// The whole point. Logging alone would leave an unscrubbed image in the
	// store — and a snapshot becomes a template, so it propagates.
	src := snapshotScrubSrc(t)
	i := strings.Index(src, "if serr := guestSendRaw(sandboxID, body,")
	if i < 0 {
		t.Fatal("scrub guard missing")
	}
	rest := src[i:]
	end := strings.Index(rest, "\n\t}\n")
	if end < 0 {
		t.Fatal("could not bound the scrub guard block")
	}
	block := rest[:end]
	if !strings.Contains(block, "return nil,") {
		t.Fatal("a failed secret scrub no longer aborts the snapshot — an image containing the caller's " +
			"secrets would be captured and stored")
	}
	if !strings.Contains(block, "log.Printf") {
		t.Fatal("a failed secret scrub no longer logs — the refusal has no explanation in the journal")
	}
}

func TestTheScrubGuardOnlyArmsWhenScrubbingWasASKEDFor(t *testing.T) {
	// Fail-closed must not become fail-always. A snapshot with no scrub request
	// has nothing to leak and must not be blocked by a busy guest agent.
	src := snapshotScrubSrc(t)
	guard := strings.Index(src, "if clearTmp || clearSSHKeys || len(scrubEnv) > 0 {")
	scrub := strings.Index(src, "if serr := guestSendRaw(sandboxID, body,")
	if guard < 0 || scrub < 0 {
		t.Fatalf("landmarks missing (guard=%d scrub=%d)", guard, scrub)
	}
	if guard > scrub {
		t.Fatal("the scrub call is no longer inside the 'was scrubbing requested' condition — every " +
			"snapshot now fails when the guest agent is briefly unreachable")
	}
}

func TestTheSnapshotSyncFailureIsVISIBLE(t *testing.T) {
	// The snapshot path's own consistency point, and the exact twin of the
	// 2026-08-15 backup bug: `_, _ = guestExec(... sync ...)`. Unsynced writes
	// live only in guest RAM and are simply absent from the rootfs copy.
	src := snapshotScrubSrc(t)
	if strings.Contains(src, `_, _ = guestExec(sandboxID, []string{"sh", "-c", "sync"}`) {
		t.Fatal("the guest sync error is discarded again — an unsynced snapshot is not crash-consistent " +
			"and looks identical to one that is")
	}
	if !strings.Contains(src, "guest sync FAILED") {
		t.Fatal("a failed guest sync no longer logs what it means")
	}
}

func TestAFailedSyncDoesNOTRefuseTheSnapshot(t *testing.T) {
	// Deliberately different from the scrub. A snapshot without a sync is still
	// a recovery point; a snapshot with unscrubbed secrets is a leak. Refusing
	// on sync would trade a real recovery point for a theoretical one — the same
	// reasoning as the backup path.
	src := snapshotScrubSrc(t)
	i := strings.Index(src, "guest sync FAILED")
	if i < 0 {
		t.Fatal("sync log line missing")
	}
	rest := src[i:]
	end := strings.Index(rest, "\n\t}\n")
	if end < 0 {
		t.Fatal("could not bound the sync guard block")
	}
	if strings.Contains(rest[:end], "return nil,") {
		t.Fatal("a failed guest sync now aborts the snapshot — that trades a real recovery point for a " +
			"theoretical one")
	}
}

func TestTheGENUINELYBestEffortGuestCallsAreLeftAlone(t *testing.T) {
	// Not every discarded guest call is a bug, and a rule that says otherwise
	// gets deleted. Two in this file are best-effort by design and must stay
	// that way: a duplicate re-probe inside a retry loop (a second send only
	// wastes a vsock RTT), and prepGuestForSnapshot's KSM dedup hint (an
	// optimisation worth ~30-40% of per-clone unique bytes, not a correctness
	// property). This test exists so a future blanket "no discarded errors"
	// sweep has to argue with a name rather than silently churn them.
	raw, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	if !strings.Contains(src, "func prepGuestForSnapshot(") {
		t.Skip("prepGuestForSnapshot has moved — re-evaluate whether its discard is still correct")
	}
	if !strings.Contains(src, "Best-effort — silently skips if the guest agent isn't reachable") {
		t.Fatal("prepGuestForSnapshot lost the comment justifying its discarded error; either restore the " +
			"justification or inspect the error")
	}
}
