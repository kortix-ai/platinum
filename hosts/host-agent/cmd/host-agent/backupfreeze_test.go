package main

// A consistency point has to hold across the thing it is making consistent.
//
// THE 2026-08-20 DAMAGED BACKUP. prep_snapshot's `sync` settles the guest
// filesystem at time T; the clone runs at T+Δ, after the vsock round trip and
// two gates, with the guest writing throughout. FICLONE's atomicity was read as
// closing that gap. It does not — atomicity is a property of the BLOCKS and only
// promises the image is not torn, not that ext4's metadata is self-consistent at
// the instant taken. What came back on restore:
//
//	Unattached inode 393742 ~ Connect to /lost+found? yes
//	Inode 393742 ref count is 2, should be 1
//	Block bitmap differences:  -1697349 +(1697350--1697351)
//
// The backup that produced it recorded "noFlush": false. The flush ran and
// succeeded — flushing was never the missing half.
//
// So the guest is frozen across the copy. Two properties have to hold, and they
// pull against each other: the freeze must cover the copy, and it must never
// cover the QUEUE — reflink is O(extents) and this fleet has logged 345,753 ms
// on one clone, so a freeze that waited in line would block a customer's writes
// for minutes and re-create the outage #596 deleted the VM pause to end.

import (
	"errors"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

// The hook exists for exactly one instant: slot held, copy not yet started.
func TestRunReflinkAdmittedFiresAfterTheGateAndBeforeTheCopy(t *testing.T) {
	var order []string
	var admitted atomic.Bool
	// `sh -c` so the command observably runs; the hook must already have fired
	// by the time it does.
	marker := t.TempDir() + "/ran"
	_, _, _, err := runReflinkAdmitted("test-admit", true, func() error {
		admitted.Store(true)
		order = append(order, "admit")
		if _, serr := os.Stat(marker); serr == nil {
			t.Error("onAdmit fired AFTER the copy — the freeze would be taken too late to " +
				"protect the image it exists for")
		}
		return nil
	}, "sh", "-c", "touch "+marker)
	if err != nil {
		t.Fatalf("reflink probe: %v", err)
	}
	order = append(order, "copy")
	if !admitted.Load() {
		t.Fatal("onAdmit never fired — the backup would clone without ever freezing the guest")
	}
	if _, serr := os.Stat(marker); serr != nil {
		t.Fatalf("the copy did not run: %v", serr)
	}
	if order[0] != "admit" {
		t.Fatalf("hook ran out of order: %v", order)
	}
}

func TestRunReflinkAdmittedDoesNotCopyWhenConsistencyHookFails(t *testing.T) {
	marker := t.TempDir() + "/ran"
	_, _, _, err := runReflinkAdmitted("test-reject", true, func() error {
		return os.ErrPermission
	}, "sh", "-c", "touch "+marker)
	if !errors.Is(err, os.ErrPermission) {
		t.Fatalf("admission failure was lost: %v", err)
	}
	if _, serr := os.Stat(marker); !errors.Is(serr, os.ErrNotExist) {
		t.Fatalf("copy ran after its consistency gate failed: %v", serr)
	}
}

// A nil hook is every other caller in the tree; it must stay a plain reflink.
func TestRunReflinkStillWorksWithoutAHook(t *testing.T) {
	marker := t.TempDir() + "/ran"
	if _, _, _, err := runReflink("test-nohook", true, "sh", "-c", "touch "+marker); err != nil {
		t.Fatalf("runReflink regressed: %v", err)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("the copy did not run: %v", err)
	}
}

func backupCase(t *testing.T) string {
	t.Helper()
	src := readSource(t, "main.go")
	i := strings.Index(src, `case "sandbox.backup":`)
	if i < 0 {
		t.Fatal("the sandbox.backup handler is gone")
	}
	j := strings.Index(src[i:], `case "sandbox.restore_from_backup":`)
	if j < 0 {
		t.Fatal("cannot bound the sandbox.backup handler")
	}
	return src[i : i+j]
}

// The freeze must be taken inside the hook, not before the gates.
func TestTheBackupFreezesInsideTheAdmitHook(t *testing.T) {
	body := backupCase(t)
	freeze := strings.Index(body, `"op": "fs_freeze"`)
	if freeze < 0 {
		t.Fatal("the backup no longer freezes the guest. `sync` alone settles the filesystem at a " +
			"moment the clone does not happen at, which is how the 2026-08-20 image came back with " +
			"an unattached inode.")
	}
	hook := strings.Index(body, "runReflinkAdmitted(")
	if hook < 0 {
		t.Fatal("the backup no longer uses the admit hook")
	}
	if freeze < hook {
		t.Fatal("the guest is frozen BEFORE runReflinkAdmitted, so the freeze covers the queue as " +
			"well as the copy. Under contention that blocks a customer's writes for the whole wait — " +
			"200.8s has been measured on this fleet — for no gain: only the copy needs the freeze.")
	}
	gate := strings.Index(body, "backupPauseGate <- struct{}{}")
	if gate < 0 || gate > hook {
		t.Fatal("the backup gate no longer precedes the clone")
	}
}

// The thaw must not be reachable only on the success path.
func TestTheBackupThawsBeforeItCanBailOut(t *testing.T) {
	body := backupCase(t)
	thaw := strings.Index(body, `"op": "fs_thaw"`)
	if thaw < 0 {
		t.Fatal("the backup never thaws the guest — its root filesystem would stay frozen until " +
			"the in-guest watchdog fires, and the watchdog is a backstop, not the plan")
	}
	for _, bail := range []string{"errors.Is(cpErr, errReflinkBusy)", "backup reflink copy: reflink unavailable"} {
		at := strings.Index(body, bail)
		if at < 0 {
			t.Fatalf("bail-out %q is gone — this ordering check is stale", bail)
		}
		if thaw > at {
			t.Fatalf("the thaw comes after the %q bail-out, so a failed clone leaves the guest "+
				"frozen and unable to write", bail)
		}
	}
}

// The degradation has to be queryable, on the same terms as noFlush: always
// present, so "no row said false" cannot be mistaken for "every image is clean".
func TestTheBackupRecordsWhetherItHeldTheFreeze(t *testing.T) {
	body := backupCase(t)
	for _, field := range []string{`"noFreeze"`, `"freezeExpired"`} {
		if !strings.Contains(body, field) {
			t.Fatalf("the backup result carries no %s. An image taken without a consistency point "+
				"is indistinguishable from one taken with it — which is the exact question the "+
				"2026-08-15 incident could not answer about the flush.", field)
		}
	}
	if !strings.Contains(body, "freezeHoldMs") {
		t.Fatal("the freeze has no bounded hold — a guest whose host dies mid-backup would never " +
			"be told to thaw except by its own watchdog")
	}
}

func TestBackupRefusesAnUnfrozenLiveCapture(t *testing.T) {
	body := backupCase(t)
	if !strings.Contains(body, "backup consistency gate: fs_freeze unavailable") {
		t.Fatal("an old guest can still produce an unfrozen live backup")
	}
	if !strings.Contains(body, `"noFreeze":      true`) {
		t.Fatal("a rejected unfrozen capture does not persist its diagnostic")
	}
}
