//go:build linux

package main

// This test is intentionally opt-in.  The runner supplies a private network
// namespace, an isolated DATA_ROOT, a local MinIO endpoint, and the approved
// immutable template copies.  It exercises production VM, stop, S3/CAS fetch,
// and resume code without starting main(), whose host-wide reconcilers are not
// safe to run beside another host agent.

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/minio/minio-go/v7"
)

func TestSnapshotLiveRoundTrip(t *testing.T) {
	if os.Getenv("PT_SNAPSHOT_LIVE") != "1" {
		t.Skip("set PT_SNAPSHOT_LIVE=1 in the isolated Linux snapshot harness")
	}
	rootfs := mustSnapshotLiveEnv(t, "PT_SNAPSHOT_LIVE_ROOTFS")
	kernel := mustSnapshotLiveEnv(t, "PT_SNAPSHOT_LIVE_KERNEL")
	if got := mustSnapshotLiveEnv(t, "DATA_ROOT"); got != dataRoot {
		t.Fatalf("DATA_ROOT was read before test setup: got %q want %q", dataRoot, got)
	}
	client, err := s3.New(s3.FromEnv())
	if err != nil {
		t.Fatalf("task S3 client: %v", err)
	}
	s3Client = client
	casMat = cas.NewMaterializer(client.Mc(), client.Bucket(), client.KeyPrefix())
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := client.Mc().MakeBucket(ctx, client.Bucket(), minio.MakeBucketOptions{}); err != nil && !strings.Contains(err.Error(), "already") {
		t.Fatalf("create task bucket: %v", err)
	}

	const sandboxID = "sbx_snapshot_live_92354"
	const cid = 92354
	defer stopVMKeepDisk(sandboxID)

	started := time.Now().UTC()
	if _, err := startVM(sandboxID, 1, 512, 0, 2, kernel, rootfs, cid, nil); err != nil {
		t.Fatalf("production startVM: %v", err)
	}
	if !waitForGuestReady(sandboxID, guestReadyTimeout()) {
		t.Fatal("first guest boot did not become ready")
	}
	nonce := fmt.Sprintf("snapshot-live-92354-%d", time.Now().UnixNano())
	markerCmd := fmt.Sprintf(`nonce=%q; export nonce; setsid nohup sh -c 'n=0; while :; do n=$((n+1)); printf "%%s %%s\n" "$nonce" "$n" > /run/.snapshot-live-counter; sleep 0.1; done' >/dev/null 2>&1 & pid=$!; printf '%%s\n' "$pid" >/root/.snapshot-live-pid; sleep 1; cat /root/.snapshot-live-pid /run/.snapshot-live-counter; awk '{print $3, $22}' "/proc/$pid/stat"`, nonce)
	markerFields := strings.Fields(snapshotLiveGuestExec(t, sandboxID, markerCmd))
	if len(markerFields) != 5 || markerFields[1] != nonce || markerFields[3] == "Z" {
		t.Fatalf("start persistent memory marker: got %q", markerFields)
	}
	markerPID := markerFields[0]
	markerCounter, err := strconv.Atoi(markerFields[2])
	if err != nil || markerCounter < 1 {
		t.Fatalf("start persistent memory counter %q: %v", markerFields[2], err)
	}
	markerStartTime := markerFields[4]
	t.Logf("first VM ready at %s", time.Now().UTC().Format(time.RFC3339Nano))

	// Keep stop production-real but make this test own publication synchronously:
	// an isolated harness has no CP endpoint to receive the asynchronous refs POST.
	t.Setenv("PT_STOP_SNAP_S3", "0")
	if err := pauseAndSave(sandboxID, "snapshot-live-capture-92354"); err != nil {
		t.Fatalf("production pauseAndSave: %v", err)
	}
	jail := filepath.Join(dataRoot, "vms", sandboxID)
	beforeRootfsSHA := sha256File(t, filepath.Join(jail, "rootfs.ext4"))
	refs, err := uploadVMDirToS3(context.Background(), sandboxID, jail)
	if err != nil {
		t.Fatalf("production uploadVMDirToS3: %v", err)
	}
	if !refs.HasRootfs() || !refs.HasMemory() || refs.DescriptorKey == "" {
		t.Fatalf("incomplete production snapshot refs: %+v", refs)
	}
	t.Logf("stop/upload complete generation=%s after=%s", refs.Generation, time.Since(started).Round(time.Millisecond))

	// Move the local generation aside, retaining it until the restored copy has
	// passed identity and guest-continuity checks.  A fetch must reconstruct the
	// live paths; it may not depend on an already usable local snapshot.
	backupRootfs := filepath.Join(jail, "rootfs.before-"+refs.Generation)
	backupSnap := filepath.Join(jail, "stop-snap.before-"+refs.Generation)
	if err := os.Rename(filepath.Join(jail, "rootfs.ext4"), backupRootfs); err != nil {
		t.Fatalf("stage local rootfs aside: %v", err)
	}
	if err := os.Rename(filepath.Join(jail, "stop-snap"), backupSnap); err != nil {
		t.Fatalf("stage local stop snapshot aside: %v", err)
	}
	if err := downloadVMDirFromS3(context.Background(), sandboxID, jail, refs); err != nil {
		t.Fatalf("production downloadVMDirFromS3: %v", err)
	}
	if got := sha256File(t, filepath.Join(jail, "rootfs.ext4")); got != beforeRootfsSHA {
		t.Fatalf("restored rootfs checksum=%s want=%s", got, beforeRootfsSHA)
	}

	result, err := runSnapshotStartLifecycle(sandboxID, jail, &refs,
		func() error { return downloadVMDirFromS3(context.Background(), sandboxID, jail, refs) },
		func() (string, error) { return loadAndResumeLocked(sandboxID, nil) })
	if err != nil {
		t.Fatalf("production snapshot start lifecycle: %v", err)
	}
	defer result.releaseLifecycle()
	if result.AlreadyRunning {
		t.Fatal("snapshot start unexpectedly found a running VM")
	}
	time.Sleep(2 * time.Second)
	resumedMarker := snapshotLiveGuestExec(t, sandboxID, fmt.Sprintf(`pid=$(cat /root/.snapshot-live-pid); test "$pid" = %q; test -r "/proc/$pid/cmdline"; cat /run/.snapshot-live-counter; awk '{print $3, $22}' "/proc/$pid/stat"`, markerPID))
	resumedFields := strings.Fields(resumedMarker)
	if len(resumedFields) != 4 || resumedFields[0] != nonce || resumedFields[2] == "Z" || resumedFields[3] != markerStartTime {
		t.Fatalf("restored persistent process nonce: got %q want %q", resumedMarker, nonce)
	}
	resumedCounter, err := strconv.Atoi(resumedFields[1])
	if err != nil || resumedCounter <= markerCounter {
		t.Fatalf("restored persistent process counter=%q want greater than %d: %v", resumedFields[1], markerCounter, err)
	}
	t.Logf("restored VM ready at %s", time.Now().UTC().Format(time.RFC3339Nano))
	result.releaseLifecycle()

	t.Run("StaleRefsPreferLocal", func(t *testing.T) {
		snapshotLiveStaleRefsPreferLocal(t, sandboxID, jail, refs, markerPID)
	})
}

// snapshotLiveStaleRefsPreferLocal drives the capture identity rules against a
// real guest, continuing from the round trip (guest running, generation G1 in
// S3, published without a capture token). Every resume must keep the guest's
// long-running process; the staged_sync phase of each fetch appears in the
// resume timing log line.
func snapshotLiveStaleRefsPreferLocal(t *testing.T, sandboxID, jail string, refsG1 SnapRefs, markerPID string) {
	ctx := context.Background()
	snapDir := filepath.Join(jail, "stop-snap")
	failFetch := func() error {
		t.Error("the authoritative generation was fetched over a newer local capture")
		return errors.New("unexpected authoritative fetch")
	}
	var fetches int
	countedFetch := func(refs SnapRefs) func() error {
		return func() error {
			fetches++
			// Exactly what sandbox.start's fetchAuthoritative does.
			return downloadVMDirFromS3WithLifecycle(ctx, sandboxID, jail, refs, true, true, false)
		}
	}
	stop := func(token string) {
		t.Helper()
		if err := pauseAndSave(sandboxID, token); err != nil {
			t.Fatalf("production pauseAndSave(%s): %v", token, err)
		}
	}
	start := func(label string, refs SnapRefs, fetch func() error) snapshotStartLifecycleResult {
		t.Helper()
		result, err := runSnapshotStartLifecycle(sandboxID, jail, &refs, fetch, func() (string, error) {
			return loadAndResumeLocked(sandboxID, nil)
		})
		if err != nil {
			t.Fatalf("%s: snapshot start lifecycle: %v", label, err)
		}
		result.releaseLifecycle()
		if result.AlreadyRunning {
			t.Fatalf("%s: start unexpectedly found a running VM", label)
		}
		t.Logf("%s: resumedFrom=%s token=%s generation=%s", label, result.ResumedFrom, result.ResumedCaptureToken, result.ResumedGeneration)
		time.Sleep(2 * time.Second)
		snapshotLiveGuestExec(t, sandboxID, fmt.Sprintf(`test "$(cat /root/.snapshot-live-pid)" = %q; test -r "/proc/%s/cmdline"; test "$(cat /root/.second)" = second`, markerPID, markerPID))
		return result
	}
	t1, t2, t3, t4, t5 := restoreTestToken(1), restoreTestToken(2), restoreTestToken(3), restoreTestToken(4), restoreTestToken(5)

	// 1. A newer local capture whose upload has not landed. The control plane's
	// refs still name G1, under the current stop's token: resume local.
	snapshotLiveGuestExec(t, sandboxID, `echo second > /root/.second; sync`)
	stop(t2)
	refsG1T2 := refsG1
	refsG1T2.CaptureToken = t2
	if got := start("same capture, unpublished", refsG1T2, failFetch); got.ResumedFrom != resumedFromLocal || got.ResumedCaptureToken != t2 || got.ResumedGeneration != "" {
		t.Fatalf("same capture, unpublished: %#v", got)
	}

	// 2. Stop again and publish G2 the way the background uploader does, then
	// start with refs from an OLDER stop epoch: the newer local capture wins.
	stop(t3)
	refsG2, err := uploadVMDirToS3(ctx, sandboxID, jail)
	if err != nil {
		t.Fatalf("production uploadVMDirToS3: %v", err)
	}
	refsG2.CaptureToken = t3
	if err := writeStopSnapIncarnation(snapDir, refsG2); err != nil {
		t.Fatalf("stamp uploaded generation: %v", err)
	}
	refsG1T1 := refsG1
	refsG1T1.CaptureToken = t1
	if got := start("older refs epoch", refsG1T1, failFetch); got.ResumedFrom != resumedFromLocal || got.ResumedCaptureToken != t3 || got.ResumedGeneration != refsG2.Generation {
		t.Fatalf("older refs epoch: %#v", got)
	}

	// 3. The local pair is lost: the authoritative G2 is fetched exactly once.
	stop(t4)
	for _, name := range []string{"rootfs.ext4", "stop-snap"} {
		if err := os.Rename(filepath.Join(jail, name), filepath.Join(jail, "lost-"+t4+"-"+name)); err != nil {
			t.Fatalf("lose local %s: %v", name, err)
		}
	}
	fetches = 0
	if got := start("local lost", refsG2, countedFetch(refsG2)); fetches != 1 || got.ResumedFrom != resumedFromFetched || got.ResumedGeneration != refsG2.Generation {
		t.Fatalf("local lost: fetches=%d result=%#v", fetches, got)
	}

	// 4. A poisoned journal and a planted candidate: recovery quarantines the
	// local state (never deletes it) and the start fetches G2.
	stop(t5)
	if err := os.WriteFile(snapshotRestoreJournalPath(jail), []byte("not-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	planted, err := newSnapshotRestoreCandidate(jail, refsG2.Generation)
	if err != nil {
		t.Fatal(err)
	}
	fetches = 0
	if got := start("poisoned journal", refsG2, countedFetch(refsG2)); fetches != 1 || got.ResumedFrom != resumedFromFetched {
		t.Fatalf("poisoned journal: fetches=%d result=%#v", fetches, got)
	}
	broken, _ := filepath.Glob(filepath.Join(jail, snapshotBrokenStatePrefix+"*"))
	if len(broken) != 1 {
		t.Fatalf("want one quarantine dir, got %v", broken)
	}
	if info, err := os.Stat(filepath.Join(broken[0], "rootfs.ext4")); err != nil || info.Size() == 0 {
		t.Fatalf("the quarantined capture lost its rootfs: %v", err)
	}
	if _, err := os.Lstat(planted); !os.IsNotExist(err) {
		t.Fatalf("the planted candidate is still at the jail root: %v", err)
	}
}

func snapshotLiveGuestExec(t *testing.T, sandboxID, command string) string {
	t.Helper()
	got, err := guestExec(sandboxID, []string{"sh", "-c", command}, 15*time.Second)
	if err != nil {
		t.Fatalf("guest exec %q: %v", command, err)
	}
	result, ok := got.(map[string]any)
	if !ok || fmt.Sprint(result["exit_code"]) != "0" {
		t.Fatalf("guest exec %q: result=%v", command, got)
	}
	return fmt.Sprint(result["stdout"])
}

func mustSnapshotLiveEnv(t *testing.T, name string) string {
	t.Helper()
	chProcRoot = "/proc" // its hypervisors are real ones (fake_ch_test.go)
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	t.Fatalf("%s is required by the isolated snapshot harness", name)
	return ""
}

func sha256File(t *testing.T, path string) string {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		t.Fatalf("hash %s: %v", path, err)
	}
	return fmt.Sprintf("%x", h.Sum(nil))
}
