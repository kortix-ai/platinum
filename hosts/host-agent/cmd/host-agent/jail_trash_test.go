package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// withJailTrashRoot points dataRoot at a temp dir and mountinfo at an empty file
// for the life of the test.
func withJailTrashRoot(t *testing.T) string {
	t.Helper()
	prevRoot, prevMI := dataRoot, jailTrashMountInfo
	dataRoot = t.TempDir()
	mi := filepath.Join(t.TempDir(), "mountinfo")
	if err := os.WriteFile(mi, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	jailTrashMountInfo = mi
	t.Cleanup(func() { dataRoot, jailTrashMountInfo = prevRoot, prevMI })
	return dataRoot
}

func trashEntries(t *testing.T) []string {
	t.Helper()
	ents, err := os.ReadDir(filepath.Join(dataRoot, jailTrashDirName))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range ents {
		out = append(out, e.Name())
	}
	return out
}

func TestTrashJailDirMovesTheDirOutOfVms(t *testing.T) {
	root := withJailTrashRoot(t)
	jail := filepath.Join(root, "vms", "sbx_A")
	mustMkFile(t, filepath.Join(jail, "stop-snap", "stop-meta.json"), "{}")
	mustMkFile(t, filepath.Join(jail, "rootfs.ext4"), "rootfs")

	moved, err := trashJailDir("sbx_A")
	if err != nil || !moved {
		t.Fatalf("trashJailDir = (%v, %v), want (true, nil)", moved, err)
	}
	if _, err := os.Stat(jail); !os.IsNotExist(err) {
		t.Fatalf("vms/sbx_A still exists (err=%v)", err)
	}
	// The boot readers list vms/ without an sbx_ filter: nothing may be left there.
	if ents, _ := os.ReadDir(filepath.Join(root, "vms")); len(ents) != 0 {
		t.Fatalf("vms/ is not empty: %v", ents)
	}
	got := trashEntries(t)
	if len(got) != 1 || !regexp.MustCompile(`^sbx_A\.[0-9]+$`).MatchString(got[0]) {
		t.Fatalf("vms-trash = %v, want one sbx_A.<digits>", got)
	}
	tomb := filepath.Join(root, jailTrashDirName, got[0])
	for _, f := range []string{"stop-snap/stop-meta.json", "rootfs.ext4"} {
		if _, err := os.Stat(filepath.Join(tomb, f)); err != nil {
			t.Fatalf("tombstone lost %s (nothing may be deleted inline): %v", f, err)
		}
	}
}

func TestTrashJailDirIsNotTheDelete(t *testing.T) {
	root := withJailTrashRoot(t)
	jail := filepath.Join(root, "vms", "sbx_B")
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatal(err)
	}
	const n = 20000
	for i := 0; i < n; i++ {
		f, err := os.Create(filepath.Join(jail, fmt.Sprintf("f%05d", i)))
		if err != nil {
			t.Fatal(err)
		}
		f.Close()
	}
	start := time.Now()
	moved, err := trashJailDir("sbx_B")
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("trashJailDir took %s: it is deleting, not renaming", d)
	}
	if err != nil || !moved {
		t.Fatalf("trashJailDir = (%v, %v)", moved, err)
	}
	got := trashEntries(t)
	if len(got) != 1 {
		t.Fatalf("vms-trash = %v", got)
	}
	if ents, _ := os.ReadDir(filepath.Join(root, jailTrashDirName, got[0])); len(ents) != n {
		t.Fatalf("tombstone has %d files, want %d", len(ents), n)
	}
	if d := sweepJailTrash(); d != 1 {
		t.Fatalf("sweepJailTrash = %d, want 1", d)
	}
	if got := trashEntries(t); len(got) != 0 {
		t.Fatalf("vms-trash not empty after sweep: %v", got)
	}
}

func TestTrashJailDirRefusesNonSandboxNames(t *testing.T) {
	root := withJailTrashRoot(t)
	mustMkFile(t, filepath.Join(root, "vms", "sbx_KEEP", "x"), "x")
	mustMkFile(t, filepath.Join(root, "templates", "x"), "x")
	mustMkFile(t, filepath.Join(root, "vms", "tpl_x", "x"), "x")
	for _, name := range []string{"", "..", "../templates", "tpl_x", "sbx_lower", "sbx_A/..", "."} {
		if _, err := trashJailDir(name); err == nil {
			t.Fatalf("trashJailDir(%q) accepted a non-sandbox name", name)
		}
	}
	if _, err := os.Stat(filepath.Join(root, jailTrashDirName)); !os.IsNotExist(err) {
		t.Fatal("vms-trash was created for a refused name")
	}
	for _, p := range []string{"vms/sbx_KEEP/x", "templates/x", "vms/tpl_x/x"} {
		if _, err := os.Stat(filepath.Join(root, p)); err != nil {
			t.Fatalf("%s was touched: %v", p, err)
		}
	}
}

func TestTrashJailDirMissingDirIsANoop(t *testing.T) {
	withJailTrashRoot(t)
	moved, err := trashJailDir("sbx_GONE")
	if moved || err != nil {
		t.Fatalf("trashJailDir on a missing dir = (%v, %v), want (false, nil)", moved, err)
	}
}

func TestTrashJailDirRefusesALiveSandbox(t *testing.T) {
	root := withJailTrashRoot(t)
	vmsMu.Lock()
	prevVMs := vms
	vms = map[string]*vmEntry{"sbx_C": {}}
	vmsMu.Unlock()
	pendingMu.Lock()
	prevPending := pendingVMs
	pendingVMs = map[string]*pendingVM{"sbx_P": {}}
	pendingMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		vms = prevVMs
		vmsMu.Unlock()
		pendingMu.Lock()
		pendingVMs = prevPending
		pendingMu.Unlock()
	})

	for _, sid := range []string{"sbx_C", "sbx_P"} {
		f := filepath.Join(root, "vms", sid, "rootfs.ext4")
		mustMkFile(t, f, "live")
		moved, err := trashJailDir(sid)
		if err == nil || moved {
			t.Fatalf("trashJailDir(%s) = (%v, %v): a live sandbox was moved", sid, moved, err)
		}
		if _, err := os.Stat(f); err != nil {
			t.Fatalf("%s jaildir was touched: %v", sid, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, jailTrashDirName)); !os.IsNotExist(err) {
		t.Fatal("vms-trash was created for a live sandbox")
	}
}

func TestTrashJailDirRefusesAJailWithAMountUnderIt(t *testing.T) {
	root := withJailTrashRoot(t)
	vmsDir := filepath.Join(root, "vms")
	mustMkFile(t, filepath.Join(vmsDir, "sbx_D", "x", "f"), "x")
	mustMkFile(t, filepath.Join(vmsDir, "sbx_DD", "f"), "x")
	// Field 5 is the mount point; exercise the octal escape too.
	line := func(mp string) string {
		return "36 35 98:0 / " + strings.ReplaceAll(mp, " ", `\040`) + " rw,noatime - xfs /dev/loop0 rw\n"
	}
	mountAt := filepath.Join(vmsDir, "sbx_D", "x")
	if err := os.WriteFile(jailTrashMountInfo, []byte(line("/")+line(mountAt)), 0o644); err != nil {
		t.Fatal(err)
	}
	if moved, err := trashJailDir("sbx_D"); err == nil || moved {
		t.Fatalf("trashJailDir(sbx_D) = (%v, %v): a jail with a mount under it was moved", moved, err)
	}
	if _, err := os.Stat(filepath.Join(vmsDir, "sbx_D", "x", "f")); err != nil {
		t.Fatalf("sbx_D was touched: %v", err)
	}
	// A mount under sbx_D/ must not block the prefix-sharing sibling sbx_DD.
	if moved, err := trashJailDir("sbx_DD"); err != nil || !moved {
		t.Fatalf("trashJailDir(sbx_DD) = (%v, %v): prefix sibling wrongly refused", moved, err)
	}

	// Escaped mount point with a space in it.
	spaced := filepath.Join(vmsDir, "sbx_E", "a b")
	mustMkFile(t, filepath.Join(spaced, "f"), "x")
	if err := os.WriteFile(jailTrashMountInfo, []byte(line(spaced)), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := trashJailDir("sbx_E"); err == nil {
		t.Fatal("an escaped mount point under the jail was not recognised")
	}
}

func TestSweepJailTrashDeletesEverythingAndKeepsFailuresForRetry(t *testing.T) {
	root := withJailTrashRoot(t)
	trash := filepath.Join(root, jailTrashDirName)
	for _, n := range []string{"sbx_A.1", "sbx_B.2", "sbx_C.3"} {
		mustMkFile(t, filepath.Join(trash, n, "sub", "f"), "x")
	}
	// Only tombstones the reaper wrote are deleted.
	mustMkFile(t, filepath.Join(trash, "not-a-tombstone", "f"), "x")
	if d := sweepJailTrash(); d != 3 {
		t.Fatalf("sweepJailTrash = %d, want 3", d)
	}
	if got := trashEntries(t); len(got) != 1 || got[0] != "not-a-tombstone" {
		t.Fatalf("vms-trash = %v, want only not-a-tombstone", got)
	}

	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions; retry half not testable")
	}
	for _, n := range []string{"sbx_D.4", "sbx_E.5"} {
		mustMkFile(t, filepath.Join(trash, n, "sub", "f"), "x")
	}
	locked := filepath.Join(trash, "sbx_E.5", "sub")
	if err := os.Chmod(locked, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(locked, 0o755) })
	if d := sweepJailTrash(); d != 1 {
		t.Fatalf("sweepJailTrash with one undeletable entry = %d, want 1", d)
	}
	if _, err := os.Stat(filepath.Join(trash, "sbx_E.5")); err != nil {
		t.Fatalf("failed tombstone was not kept for retry: %v", err)
	}
	if err := os.Chmod(locked, 0o755); err != nil {
		t.Fatal(err)
	}
	if d := sweepJailTrash(); d != 1 {
		t.Fatalf("retry sweep = %d, want 1", d)
	}
}

func TestJailTrashLoopSweepsCrashLeftoversAtBoot(t *testing.T) {
	root := withJailTrashRoot(t)
	trash := filepath.Join(root, jailTrashDirName)
	mustMkFile(t, filepath.Join(trash, "sbx_A.1", "f"), "x")
	mustMkFile(t, filepath.Join(trash, "sbx_B.2", "f"), "x")

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { jailTrashLoop(ctx); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for len(trashEntries(t)) != 0 {
		if time.Now().After(deadline) {
			cancel()
			t.Fatalf("boot sweep did not clear vms-trash: %v", trashEntries(t))
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("jailTrashLoop did not exit on ctx cancel")
	}
}

func TestJailTrashKickCoalesces(t *testing.T) {
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); kickJailTrash() }()
	}
	ch := make(chan struct{})
	go func() { wg.Wait(); close(ch) }()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatal("kickJailTrash blocked")
	}
	select { // drain so later tests start clean
	case <-jailTrashKick:
	default:
	}
}

func TestSourceGuardReapDiskDeletesOffTheBeat(t *testing.T) {
	mainSrc, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(mainSrc)
	i := strings.Index(src, "resp.ReapDisk {")
	if i < 0 {
		t.Fatal("reaper loop not found")
	}
	end := strings.Index(src[i:], "resp.ReapTemplates")
	if end < 0 {
		t.Fatal("reaper loop end not found")
	}
	loop := stripGoComments(src[i : i+end])
	for _, want := range []string{"trashJailDir(sid)", "releaseStoppedIPHold(sid)"} {
		if !strings.Contains(loop, want) {
			t.Fatalf("ReapDisk loop lost %s", want)
		}
	}
	if strings.Contains(loop, "os.RemoveAll") {
		t.Fatal("ReapDisk loop deletes on the heartbeat goroutine again")
	}
	if !strings.Contains(src, `guard("jailTrash")`) {
		t.Fatal("jailTrashLoop is not started from main()")
	}

	trashSrc, err := os.ReadFile("jail_trash.go")
	if err != nil {
		t.Fatal(err)
	}
	ts := stripGoComments(string(trashSrc))
	fn := func(name string) string {
		j := strings.Index(ts, "func "+name+"(")
		if j < 0 {
			t.Fatalf("%s not found", name)
		}
		body := ts[j:]
		if k := strings.Index(body[1:], "\nfunc "); k >= 0 {
			body = body[:k+1]
		}
		return body
	}
	if !strings.Contains(fn("sweepJailTrash"), "os.RemoveAll") {
		t.Fatal("sweepJailTrash no longer deletes")
	}
	trash := fn("trashJailDir")
	for _, want := range []string{"vms[sid]", "isPendingRecovery(sid)", "chPidForSock(", "mountedUnder(src)"} {
		k := strings.Index(trash, want)
		if k < 0 {
			t.Fatalf("trashJailDir lost its %s guard", want)
		}
		if k > strings.Index(trash, "os.Rename(") {
			t.Fatalf("trashJailDir checks %s AFTER the rename", want)
		}
	}
}

// An unreadable mountinfo cannot prove the jail is mount-free, so the reap is
// refused and the directory stays where teardown code can find it.
func TestTrashJailDirRefusesWhenMountinfoIsUnreadable(t *testing.T) {
	root := withJailTrashRoot(t)
	sid := "sbx_01TESTUNREADABLEMOUNTINFO0"
	src := filepath.Join(root, "vms", sid)
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	jailTrashMountInfo = filepath.Join(t.TempDir(), "missing")
	if moved, err := trashJailDir(sid); err == nil || moved {
		t.Fatalf("trashJailDir = (%v, %v), want a refusal", moved, err)
	}
	if _, err := os.Stat(src); err != nil {
		t.Fatalf("jail dir must stay in place: %v", err)
	}
	if got := trashEntries(t); len(got) != 0 {
		t.Fatalf("vms-trash entries = %v, want none", got)
	}
}

// A stop hands the previous memory image to the trash queue instead of freeing
// its extents inline, and an fd already open on it keeps reading.
func TestTrashStopSnapDirQueuesTheOldImage(t *testing.T) {
	root := withJailTrashRoot(t)
	snap := filepath.Join(root, "vms", "sbx_A", "stop-snap")
	mustMkFile(t, filepath.Join(snap, "memory-ranges"), "old image")
	held, err := os.Open(filepath.Join(snap, "memory-ranges"))
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()

	if err := trashStopSnapDir("sbx_A", snap); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(snap); !os.IsNotExist(err) {
		t.Fatalf("stop-snap still in the jail (err=%v)", err)
	}
	ents := trashEntries(t)
	if len(ents) != 1 || !jailTombstoneRe.MatchString(ents[0]) || !strings.HasPrefix(ents[0], "sbx_A.") {
		t.Fatalf("trash = %v, want one sbx_A tombstone the sweeper deletes", ents)
	}
	if b := make([]byte, 9); func() bool { n, _ := held.ReadAt(b, 0); return n != 9 || string(b) != "old image" }() {
		t.Fatal("an fd open on the old image stopped reading it")
	}
	if n := sweepJailTrash(); n != 1 || len(trashEntries(t)) != 0 {
		t.Fatalf("sweep deleted %d, trash left %v", n, trashEntries(t))
	}
	// Nothing to move: a first stop has no previous image.
	if err := trashStopSnapDir("sbx_A", snap); err != nil {
		t.Fatalf("missing stop-snap: %v", err)
	}
}
