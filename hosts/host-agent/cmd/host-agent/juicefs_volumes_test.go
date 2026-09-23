package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestJuiceFSWriteJSONConcurrentWritersToOnePathDoNotRace proves the fix for
// the shared fixed-name temp file: concurrent writers of the SAME target path
// (e.g. two attaches of one volume racing juicefsVolumeStateRoot/<id>.json,
// each holding only its own per-attachment lock) must never fail with a
// "rename ...tmp: no such file or directory" from one writer's temp file
// being stolen by another's rename. Every writer must succeed, and the file
// left behind must be one complete, valid write -- never truncated or
// interleaved bytes from two writers.
func TestJuiceFSWriteJSONConcurrentWritersToOnePathDoNotRace(t *testing.T) {
	path := filepath.Join(t.TempDir(), "vol_concurrent.json")
	const writers = 8
	var wg sync.WaitGroup
	errs := make([]error, writers)
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			errs[i] = writeJuiceFSJSON(path, map[string]int{"writer": i})
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("writer %d failed: %v", i, err)
		}
	}
	var got map[string]int
	if err := readJuiceFSJSON(path, &got); err != nil {
		t.Fatalf("final file is not valid JSON: %v", err)
	}
	if _, ok := got["writer"]; !ok {
		t.Fatalf("final file does not contain a complete write: %#v", got)
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".tmp") {
			t.Fatalf("a temp file was left behind: %s", entry.Name())
		}
	}
}

// TestJuiceFSSummaryLogicalUsageSubtractsTheDirectoryItself proves the usage
// off-by-root fix: `juicefs summary --depth 0 <path>` always counts <path>'s
// own directory inode and its (fixed 4 KiB) entry, so a directory with no
// contents at all must report zero, not "1 inode, 4096 bytes".
func TestJuiceFSSummaryLogicalUsageSubtractsTheDirectoryItself(t *testing.T) {
	logicalBytes, inodes, err := juicefsSummaryLogicalUsage([]string{"4096", "1", "0"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if logicalBytes != 0 || inodes != 0 {
		t.Fatalf("an empty directory did not report zero usage: bytes=%d inodes=%d", logicalBytes, inodes)
	}
	logicalBytes, inodes, err = juicefsSummaryLogicalUsage([]string{"1052672", "3", "5"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if logicalBytes != 1052672-4096 || inodes != 3+5-1 {
		t.Fatalf("usage was not corrected for the target directory itself: bytes=%d inodes=%d", logicalBytes, inodes)
	}
	// A summary smaller than the fixed root accounting (should not happen in
	// practice) must floor at zero rather than go negative.
	if logicalBytes, inodes, err = juicefsSummaryLogicalUsage([]string{"100", "1", "0"}); err != nil || logicalBytes != 0 || inodes != 0 {
		t.Fatalf("undersized summary was not floored at zero: bytes=%d inodes=%d err=%v", logicalBytes, inodes, err)
	}
	for _, bad := range [][]string{{"x", "1", "0"}, {"100", "x", "0"}, {"100", "1", "x"}, {"100"}, nil} {
		if _, _, err := juicefsSummaryLogicalUsage(bad); err == nil {
			t.Fatalf("invalid summary row %#v was accepted", bad)
		}
	}
}

// TestJuiceFSLogicalUsageIsComputedTheSameWayEverywhere is a structural
// guard against exactly the failure mode the fix warns about: two
// CP-visible usage/logical-accounting surfaces disagreeing by one directory.
// Every place a raw juicefsSummaryRow becomes a reported logicalBytes/inodes
// number must go through the one shared, root-subtracting helper.
func TestJuiceFSLogicalUsageIsComputedTheSameWayEverywhere(t *testing.T) {
	volumes := srcOf(t, "juicefs_volumes.go")
	git := srcOf(t, "juicefs_git.go")
	for _, fn := range []struct{ src, name string }{
		{volumes, "func juicefsUsage("},
		{volumes, "func snapshotJuiceFSVolume("},
		{volumes, "func juicefsQuotaRepairStrict("},
		{git, "func juicefsGitProjectEvidence("},
	} {
		body := funcBody(t, fn.src, fn.name)
		if !strings.Contains(body, "juicefsSummaryLogicalUsage(") {
			t.Fatalf("%s does not use the shared root-subtracting usage helper", fn.name)
		}
	}
}

func TestJuiceFSFingerprintExcludesSecrets(t *testing.T) {
	a := juicefsConfig{MetaURL: "postgres://juicefs@db.example.test:5432/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600", MetaTLSCAHash: strings.Repeat("a", 64), Endpoint: "https://s3.fr-par.scw.cloud", Region: "fr-par", Bucket: "dev-shared", Prefix: "juicefs-dev", MountRoot: "/var/lib/platinum/juicefs/dev", CacheSizeMiB: 4096, FreeSpaceRatio: "0.1", FilesystemName: "platinum-dev", FilesystemUUID: "550e8400-e29b-41d4-a716-446655440000"}
	b := a
	a.AccessKey, a.SecretKey, b.AccessKey, b.SecretKey = "one", "one-secret", "two", "two-secret"
	af, err := juicefsConfigFingerprint(a)
	if err != nil {
		t.Fatal(err)
	}
	bf, err := juicefsConfigFingerprint(b)
	if err != nil {
		t.Fatal(err)
	}
	if af != bf {
		t.Fatal("credentials changed JuiceFS configuration fingerprint")
	}
}

func TestJuiceFSMetadataCAUsesPinnedPEMReader(t *testing.T) {
	src := srcOf(t, "juicefs_volumes.go")
	config := funcBody(t, src, "func juicefsConfigFromEnv(")
	if !strings.Contains(config, "juicefsRootOnlyPEMFileSHA256") || strings.Contains(config, "juicefsRootOnlyFileSHA256") {
		t.Fatal("metadata CA hashing still uses the single-line password reader")
	}
	pemReader := funcBody(t, src, "func juicefsRootOnlyPEMFile(")
	for _, required := range []string{"juicefsReadRootOnlyFile(path, true)", "pem.Decode", "x509.ParseCertificate"} {
		if !strings.Contains(pemReader, required) {
			t.Fatalf("metadata CA reader lacks trusted PEM validation %q", required)
		}
	}
	reader := funcBody(t, src, "func juicefsReadRootOnlyFile(")
	for _, required := range []string{"syscall.O_NOFOLLOW", "syscall.Fstat", "st.Uid != 0", "st.Gid != 0", "io.LimitReader"} {
		if !strings.Contains(reader, required) {
			t.Fatalf("root-only credential/CA reader lacks inode ownership proof %q", required)
		}
	}
}

func TestJuiceFSStartedReceiptBecomesDurableManualRequiredWhenUnprovable(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	receipt := juicefsOperationReceipt{
		OperationID: "op_manual_checkpoint", Kind: "checkpoint", State: "started", CommandOp: "volume.juicefs_snapshot",
		VolumeID: "volume_manual", OrganizationID: "org_manual", SnapshotID: "snapshot_manual", VolumeGeneration: "1", NamespaceFingerprint: strings.Repeat("a", 64),
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), receipt); err != nil {
		t.Fatal(err)
	}
	status, err := juicefsOperationStatus(receipt.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	if status["state"] != "manual_required" || status["resolution"] != "namespace_mutation" {
		t.Fatalf("unexpected manual status: %#v", status)
	}
	if _, ok := status["result"]; ok {
		t.Fatalf("manual status exposed a completion result: %#v", status)
	}
	var persisted juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), &persisted); err != nil {
		t.Fatal(err)
	}
	if persisted.State != "manual_required" || persisted.Resolution != "namespace_mutation" || persisted.Result != nil {
		t.Fatalf("manual state was not durably fenced: %#v", persisted)
	}
	// A second status lookup must observe the terminal operator state rather
	// than retrying clone/destructive cleanup or returning to started.
	status, err = juicefsOperationStatus(receipt.OperationID)
	if err != nil || status["state"] != "manual_required" || status["resolution"] != "namespace_mutation" {
		t.Fatalf("manual state did not converge: status=%#v err=%v", status, err)
	}
}

func TestJuiceFSStatusGraceAllowsExactLateCompletion(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	receipt := juicefsOperationReceipt{
		OperationID: "op_status_grace", Kind: "checkpoint", State: "started", CommandOp: "volume.juicefs_snapshot",
		VolumeID: "volume_status", OrganizationID: "org_status", SnapshotID: "snapshot_status", VolumeGeneration: "1", NamespaceFingerprint: strings.Repeat("b", 64), UpdatedAt: time.Now().UTC(),
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), receipt); err != nil {
		t.Fatal(err)
	}
	status, err := juicefsOperationStatus(receipt.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	if status["state"] != "started" {
		t.Fatalf("in-flight status was prematurely fenced: %#v", status)
	}
	var persisted juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), &persisted); err != nil {
		t.Fatal(err)
	}
	if persisted.State != "started" {
		t.Fatalf("grace status changed durable intent: %#v", persisted)
	}

	completed := receipt
	completed.State = "succeeded"
	completed.Result = map[string]any{"volumeId": receipt.VolumeID, "snapshotId": receipt.SnapshotID, "published": true}
	if err := juicefsWriteOperationReceipt(completed); err != nil {
		t.Fatalf("exact handler completion lost to concurrent status: %v", err)
	}
	status, err = juicefsOperationStatus(receipt.OperationID)
	if err != nil || status["state"] != "succeeded" {
		t.Fatalf("late exact completion did not win: status=%#v err=%v", status, err)
	}
}

func TestJuiceFSConservativeRecoveryInitReceiptBindsExactFallbackIdentity(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	payload := []byte(`{"operationId":"op_conservative_init","incidentId":"incident_conservative","previousRootGeneration":"101","rootGeneration":"102","agentGeneration":"agent_conservative","volumeId":"volume_conservative","organizationId":"org_conservative","volumeGeneration":7,"quotaBytes":1073741824,"inodeQuota":17,"namespaceFingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","quotaRepairLeaseId":"lease_conservative"}`)
	if err := juicefsPersistOperationIntent("volume.juicefs_root_recovery_conservative_init", payload); err != nil {
		t.Fatal(err)
	}
	var receipt juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath("op_conservative_init"), &receipt); err != nil {
		t.Fatal(err)
	}
	if receipt.Kind != "root_recovery_conservative_init" || receipt.State != "started" || receipt.VolumeID != "volume_conservative" || receipt.ProjectID != "" || receipt.VolumeGeneration != "7" || receipt.ProjectQuotaBytes != 1073741824 || receipt.ProjectInodeQuota != 17 || receipt.QuotaRepairIncidentID != "incident_conservative" || receipt.QuotaRepairLeaseID != "lease_conservative" || receipt.PreviousRootGeneration != "101" || receipt.RootGeneration != "102" || receipt.AgentGeneration != "agent_conservative" {
		t.Fatalf("conservative init receipt lost immutable recovery identity: %#v", receipt)
	}
	var invalid juicefsRootRecoveryConservativeInitRequest
	if err := json.Unmarshal([]byte(`{"operationId":"op_bad_conservative","incidentId":"incident_bad","previousRootGeneration":"1","rootGeneration":"2","agentGeneration":"agent_bad","volumeId":"v","projectId":"p","organizationId":"o","quotaRepairLeaseId":"lease_bad"}`), &invalid); err != nil {
		t.Fatal(err)
	}
	if err := invalid.validated(); err == nil {
		t.Fatal("conservative init accepted a mixed volume/project resource identity")
	}
}

func TestJuiceFSExactCompletionCanResolveManualReceipt(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	receipt := juicefsOperationReceipt{
		OperationID: "op_manual_late_success", Kind: "checkpoint", State: "started", CommandOp: "volume.juicefs_snapshot",
		VolumeID: "volume_manual_late", OrganizationID: "org_manual_late", SnapshotID: "snapshot_manual_late", VolumeGeneration: "1", NamespaceFingerprint: strings.Repeat("c", 64), UpdatedAt: time.Now().Add(-juicefsManualResolutionGrace - time.Second).UTC(),
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), receipt); err != nil {
		t.Fatal(err)
	}
	status, err := juicefsOperationStatus(receipt.OperationID)
	if err != nil || status["state"] != "manual_required" {
		t.Fatalf("old unprovable operation was not fenced: status=%#v err=%v", status, err)
	}
	completed := receipt
	completed.State = "succeeded"
	completed.Result = map[string]any{"volumeId": receipt.VolumeID, "snapshotId": receipt.SnapshotID, "published": true}
	if err := juicefsWriteOperationReceipt(completed); err != nil {
		t.Fatalf("exact success could not supersede manual recovery: %v", err)
	}
	status, err = juicefsOperationStatus(receipt.OperationID)
	if err != nil || status["state"] != "succeeded" {
		t.Fatalf("manual receipt did not converge to later exact success: status=%#v err=%v", status, err)
	}
}

func TestJuiceFSPersistedRecoveryFenceRequiresQuotaAckAndROAck(t *testing.T) {
	oldQuotaRoot, oldRootRoot := juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot
	oldGitRoot, oldIncidentRoot := juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot
	juicefsRootMountState.Lock()
	oldGeneration, oldIncident, oldRecovering, oldFenced, oldUnhealthy := juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced, juicefsRootMountState.unhealthySuccessive
	juicefsRootMountState.Unlock()
	juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot = t.TempDir(), t.TempDir()
	// The fence is the OR of four recovery predicates. Leaving the git and
	// incident roots on their real absolute paths made the result depend on the
	// machine: on a host that has a root-owned /var/lib/platinum the ReadDir
	// fails with EACCES, which is not IsNotExist, so "unreadable state is also a
	// fence" correctly kept the fence up and this assertion failed. It passed on
	// CI only because a runner has no /var/lib/platinum at all. Point every root
	// at a temp dir so the test states the property instead of the environment.
	juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot = oldQuotaRoot, oldRootRoot
		juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot = oldGitRoot, oldIncidentRoot
		juicefsRootMountState.Lock()
		juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced, juicefsRootMountState.unhealthySuccessive = oldGeneration, oldIncident, oldRecovering, oldFenced, oldUnhealthy
		juicefsRootMountState.Unlock()
	})
	setFence := func(v bool) {
		juicefsRootMountState.Lock()
		juicefsRootMountState.fenced, juicefsRootMountState.recovering = v, false
		juicefsRootMountState.Unlock()
	}
	quota := juicefsQuotaRecoveryState{VolumeID: "volume_fence", OrganizationID: "org_fence", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 1, State: "ready"}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(quota.VolumeID), quota); err != nil {
		t.Fatal(err)
	}
	setFence(false)
	juicefsRestoreQuotaRecoveryFenceFromDisk()
	if !juicefsRootMountFenced() {
		t.Fatal("ready-but-unacknowledged quota repair cleared startup fence")
	}
	quota.State = "acknowledged"
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(quota.VolumeID), quota); err != nil {
		t.Fatal(err)
	}
	ro := juicefsRootRecoveryState{IncidentID: "incident_fence", PreviousRootGeneration: "10\x00x", RootGeneration: "11\x00x", AgentGeneration: "agent", AttachmentID: "attachment_fence", VolumeID: quota.VolumeID, OrganizationID: quota.OrganizationID, NamespaceFingerprint: quota.NamespaceFingerprint, VolumeGeneration: "1", AttachEpoch: 1, State: "transport_required"}
	if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(ro.AttachmentID), ro); err != nil {
		t.Fatal(err)
	}
	setFence(false)
	juicefsRestoreQuotaRecoveryFenceFromDisk()
	if !juicefsRootMountFenced() {
		t.Fatal("unacknowledged RO transport recovery cleared startup fence")
	}
	ro.State, ro.AckOperationID, ro.NewAttachEpoch = "acknowledged", "op_ro_ack", 2
	if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(ro.AttachmentID), ro); err != nil {
		t.Fatal(err)
	}
	setFence(true)
	juicefsRestoreQuotaRecoveryFenceFromDisk()
	if juicefsRootMountFenced() {
		t.Fatal("fully acknowledged recovery state did not clear startup fence")
	}
}

func TestJuiceFSRootRecoveryAckReceiptBindsIncidentAndEpochs(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	payload := json.RawMessage(`{"operationId":"op_root_ack","incidentId":"incident_root_ack","attachmentId":"attachment_root_ack","volumeId":"volume_root_ack","organizationId":"org_root_ack","namespaceFingerprint":"` + strings.Repeat("d", 64) + `","volumeGeneration":1,"previousRootGeneration":"42","rootGeneration":"43","oldAttachEpoch":7,"newAttachEpoch":8}`)
	if err := juicefsPersistOperationIntent("volume.juicefs_root_recovery_ack", payload); err != nil {
		t.Fatal(err)
	}
	result := map[string]any{"attachmentId": "attachment_root_ack", "volumeId": "volume_root_ack", "volumeGeneration": "1", "oldAttachEpoch": int64(7), "newAttachEpoch": int64(8), "acknowledged": true}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_root_recovery_ack", payload, result); err != nil {
		t.Fatal(err)
	}
	if got, ok := juicefsReceiptReplay("volume.juicefs_root_recovery_ack", payload); !ok || got["newAttachEpoch"] != float64(8) {
		t.Fatalf("exact root recovery acknowledgement did not replay: %#v ok=%v", got, ok)
	}
	changed := json.RawMessage(strings.Replace(string(payload), `"newAttachEpoch":8`, `"newAttachEpoch":9`, 1))
	if _, ok := juicefsReceiptReplay("volume.juicefs_root_recovery_ack", changed); ok {
		t.Fatal("root recovery acknowledgement replay accepted a different replacement epoch")
	}
}

func TestJuiceFSRootRecoveryAckValidationRequiresForwardEpochAndGenerations(t *testing.T) {
	p := juicefsRootRecoveryAckRequest{OperationID: "op_root_ack_valid", IncidentID: "incident_root_ack_valid", AttachmentID: "attachment_root_ack_valid", VolumeID: "volume_root_ack_valid", OrganizationID: "org_root_ack_valid", NamespaceFingerprint: strings.Repeat("e", 64), VolumeGeneration: "1", PreviousRootGeneration: "10", RootGeneration: "11", OldAttachEpoch: 4, NewAttachEpoch: 5}
	if err := p.validated(); err != nil {
		t.Fatalf("valid root recovery acknowledgement rejected: %v", err)
	}
	p.NewAttachEpoch = p.OldAttachEpoch
	if err := p.validated(); err == nil {
		t.Fatal("root recovery acknowledgement accepted a non-forward epoch")
	}
}

func TestJuiceFSRootRecoveryBeatSkipsAcknowledgedTombstones(t *testing.T) {
	oldRoot := juicefsRootRecoveryStateRoot
	juicefsRootRecoveryStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsRootRecoveryStateRoot = oldRoot })
	for i := 0; i < 201; i++ {
		state := juicefsRootRecoveryState{IncidentID: "incident_tombstone", PreviousRootGeneration: "1\x00x", RootGeneration: "2\x00x", AgentGeneration: "agent", AttachmentID: fmt.Sprintf("attachment_tombstone_%03d", i), VolumeID: "volume_tombstone", OrganizationID: "org_tombstone", NamespaceFingerprint: strings.Repeat("f", 64), VolumeGeneration: "1", AttachEpoch: 1, State: "acknowledged", AckOperationID: fmt.Sprintf("op_tombstone_%03d", i), NewAttachEpoch: 2}
		if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(state.AttachmentID), state); err != nil {
			t.Fatal(err)
		}
	}
	pending := juicefsRootRecoveryState{IncidentID: "incident_pending", PreviousRootGeneration: "2\x00x", RootGeneration: "3\x00x", AgentGeneration: "agent", AttachmentID: "attachment_pending", VolumeID: "volume_pending", OrganizationID: "org_pending", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "2", AttachEpoch: 3, State: "transport_required"}
	if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(pending.AttachmentID), pending); err != nil {
		t.Fatal(err)
	}
	beat := juicefsRootRecoveryForBeat()
	if len(beat) != 1 || beat[0]["attachmentId"] != pending.AttachmentID {
		t.Fatalf("acknowledged transport tombstones poisoned recovery inventory: %#v", beat)
	}
	if juicefsAllRootTransportRecoveriesResolved() {
		t.Fatal("pending RO transport recovery was treated as resolved")
	}
	pending.State, pending.AckOperationID, pending.NewAttachEpoch = "acknowledged", "op_pending_ack", 4
	if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(pending.AttachmentID), pending); err != nil {
		t.Fatal(err)
	}
	if !juicefsAllRootTransportRecoveriesResolved() {
		t.Fatal("acknowledged RO transport tombstones did not converge")
	}
}

func TestJuiceFSBootstrapLegacyLeaseAdoptionRequiresExactVerifiedIdentity(t *testing.T) {
	c := juicefsConfig{FilesystemName: "platinum-dev", FilesystemUUID: "550e8400-e29b-41d4-a716-446655440000"}
	const fp = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	good := juicefsBootstrapIdentity{Name: c.FilesystemName, UUID: c.FilesystemUUID, ConfigFingerprint: fp}
	if !juicefsBootstrapAdoptable(c, fp, good) {
		t.Fatal("exact root-only bootstrap identity was not adoptable")
	}
	for _, bad := range []juicefsBootstrapIdentity{
		{Name: c.FilesystemName, UUID: "different", ConfigFingerprint: fp},
		{Name: "different", UUID: c.FilesystemUUID, ConfigFingerprint: fp},
		{Name: c.FilesystemName, UUID: c.FilesystemUUID, ConfigFingerprint: "different"},
		{},
	} {
		if juicefsBootstrapAdoptable(c, fp, bad) {
			t.Fatalf("accepted a legacy bootstrap takeover without exact identity: %#v", bad)
		}
	}
	if juicefsBootstrapAdoptable(c, "", good) {
		t.Fatal("accepted bootstrap takeover without expected CP fingerprint")
	}
}

func TestJuiceFSRestoreEvidenceCarriesItsOwnOperationLease(t *testing.T) {
	state := juicefsRestoreState{SourceVolumeID: "source", TargetVolumeID: "target", OrganizationID: "org", SnapshotID: "snapshot", OperationID: "restore_op", CheckpointLeaseID: "restore_lease"}
	b, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	var replay juicefsRestoreState
	if err := json.Unmarshal(b, &replay); err != nil {
		t.Fatal(err)
	}
	if replay.CheckpointLeaseID != "restore_lease" || replay.OperationID != "restore_op" {
		t.Fatalf("restore operation lease did not survive durable replay: %#v", replay)
	}
	// The lost-receipt readback must fence the restore lease on its own state,
	// not compare it with the unrelated historical source checkpoint lease.
	source, err := os.ReadFile("juicefs_volumes.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(source), "state.CheckpointLeaseID != r.CheckpointLeaseID") || strings.Contains(string(source), "snapshot.CheckpointLeaseID != r.CheckpointLeaseID") {
		t.Fatal("restore receipt reconstruction does not use its own operation lease")
	}
}

func TestJuiceFSMetadataIdentityKeepsRoleButStripsPassword(t *testing.T) {
	const withOldPassword = "postgres://juicefs_role:old-password@DB.EXAMPLE.TEST:5432/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600"
	const withNewPassword = "postgres://juicefs_role:new-password@db.example.test/juicefs_dev?max_life_time=3600&max_idle_conns=1&sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4"
	oldIdentity, err := juicefsMetadataIdentity(withOldPassword)
	if err != nil {
		t.Fatal(err)
	}
	newIdentity, err := juicefsMetadataIdentity(withNewPassword)
	if err != nil {
		t.Fatal(err)
	}
	if oldIdentity != newIdentity || oldIdentity != "postgres://juicefs_role@db.example.test/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600" {
		t.Fatalf("password rotation changed canonical metadata identity: old=%q new=%q", oldIdentity, newIdentity)
	}
	roleChanged, err := juicefsMetadataIdentity("postgres://other_role:new-password@db.example.test/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600")
	if err != nil {
		t.Fatal(err)
	}
	if roleChanged == oldIdentity {
		t.Fatal("metadata role change did not change canonical identity")
	}
	for _, bad := range []string{
		"postgres://juicefs_role@db.example.test/juicefs_dev?sslmode=disable&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600",
		"postgres://juicefs_role@db.example.test/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600&application_name=host-agent",
		"postgres://juicefs_role@db.example.test/other?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600",
		"postgres://juicefs_role@db.example.test/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&sslmode=verify-full&max_open_conns=4&max_idle_conns=1&max_life_time=3600",
		"postgres://juicefs_role@db.example.test/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=0&max_idle_conns=0&max_life_time=3600",
		"postgres://juicefs_role@db.example.test/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=5&max_idle_conns=1&max_life_time=3600",
		"postgres://juicefs_role@db.example.test/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=1&max_idle_conns=2&max_life_time=3600",
		"postgresql://juicefs_role@db.example.test/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600",
	} {
		if _, err := juicefsMetadataIdentity(bad); err == nil {
			t.Fatalf("accepted unsafe metadata identity %q", bad)
		}
	}
}

func TestJuiceFSFingerprintGoldenVectorMatchesControlPlane(t *testing.T) {
	c := juicefsConfig{
		MetaURL: "postgres://juicefs_role:opaque@db.dev.internal:5432/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600", MetaTLSCAHash: strings.Repeat("a", 64), FilesystemName: "platinum-dev", FilesystemUUID: "550e8400-e29b-41d4-a716-446655440000",
		Endpoint: "https://s3.fr-par.scw.cloud/", Region: "fr-par", Bucket: "pt-dev-juicefs", Prefix: "/platinum-dev/", MountRoot: "/var/lib/platinum/juicefs/dev", CacheSizeMiB: 4096, FreeSpaceRatio: "0.10",
	}
	got, err := juicefsConfigFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	const want = "56897e3be113d30a6e6308babc2aa86f5904f28f7a68ee9e94498aaeef104321"
	if got != want {
		t.Fatalf("fingerprint=%s want=%s", got, want)
	}
	bootstrap, err := juicefsBootstrapFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	const wantBootstrap = "b39937427466dcf8f69bc520a99b65a2a4f9d5ce7db66a6c80882351cccd7e62"
	if bootstrap != wantBootstrap {
		t.Fatalf("bootstrap fingerprint=%s want=%s", bootstrap, wantBootstrap)
	}
}

func TestJuiceFSConfigRejectsCredentialBearingMetadataURL(t *testing.T) {
	t.Setenv("PT_JUICEFS_ENVIRONMENT", "development")
	for key, value := range map[string]string{
		"PT_JUICEFS_META_URL": "postgres://user:password@db.example.test/juicefs_dev?sslmode=require&max_open_conns=4&max_idle_conns=1&max_life_time=3600", "PT_JUICEFS_META_PASSWORD_FILE": "/etc/platinum/juicefs-meta-password",
		"PT_JUICEFS_S3_ENDPOINT": "https://s3.example.test", "PT_JUICEFS_S3_REGION": "fr-par", "PT_JUICEFS_S3_BUCKET": "dev", "PT_JUICEFS_S3_PREFIX": "juicefs-dev",
		"PT_JUICEFS_S3_ACCESS_KEY": "a", "PT_JUICEFS_S3_SECRET_KEY": "b", "PT_JUICEFS_MOUNT_ROOT": "/var/lib/platinum/juicefs/dev", "PT_JUICEFS_CACHE_DIR": "/var/lib/platinum/juicefs/cache",
		"PT_JUICEFS_CACHE_SIZE_MIB": "4096", "PT_JUICEFS_FREE_SPACE_RATIO": "0.1", "PT_JUICEFS_LOG_DIR": "/var/lib/platinum/juicefs/log", "PT_JUICEFS_FILESYSTEM_NAME": "platinum-dev",
	} {
		t.Setenv(key, value)
	}
	_, err := juicefsConfigFromEnv()
	if err == nil {
		t.Fatal("credential-bearing metadata URL was accepted")
	}
	// Error text is deliberately generic: configuration failures flow through
	// host-command telemetry, where a parser detail must never become a URL or
	// credential oracle. Assert the security property, not a brittle wording.
	if strings.Contains(err.Error(), "password") || strings.Contains(err.Error(), "db.example.test") {
		t.Fatalf("credential-bearing metadata URL leaked through error=%q", err)
	}
}

func TestJuiceFSHostCommandSurfaceAndCapabilityFailClosed(t *testing.T) {
	src := srcOf(t, "main.go")
	for _, op := range []string{"volume.juicefs_create", "volume.juicefs_resize", "volume.juicefs_attach", "volume.juicefs_detach", "volume.juicefs_quiesce", "volume.juicefs_checkpoint_quiesce", "volume.juicefs_checkpoint_resume", "volume.juicefs_usage", "volume.juicefs_status", "volume.juicefs_snapshot", "volume.juicefs_snapshot_delete", "volume.juicefs_restore", "volume.juicefs_delete", "volume.juicefs_join", "volume.juicefs_git_workspace_create", "volume.juicefs_git_checkpoint", "volume.juicefs_git_merge", "volume.juicefs_git_restore", "volume.juicefs_git_project_usage", "volume.juicefs_git_project_delete"} {
		if !strings.Contains(src, op) {
			t.Fatalf("missing JuiceFS command %s", op)
		}
	}
	body := map[string]any{}
	addJuiceFSVolumeCapability(body)
	if body["juicefsVolumeV"] != 0 || body["juicefsConfigFingerprint"] != nil || body["juicefsGitV"] != 0 || body["juicefsSnapshotV"] != 0 {
		t.Fatalf("disabled/incomplete JuiceFS capability did not retract: %#v", body)
	}
}

func TestJuiceFSResizeRequiresCanonicalOldQuotaFenceAndReceiptsBindIt(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	payload := json.RawMessage(`{"operationId":"op_resize_safe","volumeId":"vol_safe","organizationId":"org_safe","quotaBytes":2147483648,"inodeQuota":2000,"currentQuotaBytes":1073741824,"currentInodeQuota":1000,"volumeGeneration":7,"namespaceFingerprint":"` + strings.Repeat("a", 64) + `"}`)
	var request juicefsResizeRequest
	if err := json.Unmarshal(payload, &request); err != nil || request.validated() != nil {
		t.Fatalf("safe resize evidence did not decode/validate: request=%#v err=%v", request, err)
	}
	if request.CurrentQuotaBytes != 1<<30 || request.CurrentInodeQuota != 1000 {
		t.Fatalf("resize lost canonical old quota fence: %#v", request)
	}
	if err := juicefsPersistOperationIntent("volume.juicefs_resize", payload); err != nil {
		t.Fatal(err)
	}
	result := map[string]any{"volumeId": "vol_safe", "organizationId": "org_safe", "quotaBytes": int64(2 << 30), "inodeQuota": int64(2000), "volumeGeneration": "7", "namespaceFingerprint": strings.Repeat("a", 64)}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_resize", payload, result); err != nil {
		t.Fatal(err)
	}
	if _, ok := juicefsReceiptReplay("volume.juicefs_resize", payload); !ok {
		t.Fatal("same resize replay did not converge")
	}
	changed := json.RawMessage(strings.Replace(string(payload), `"currentQuotaBytes":1073741824`, `"currentQuotaBytes":3221225472`, 1))
	if _, ok := juicefsReceiptReplay("volume.juicefs_resize", changed); ok {
		t.Fatal("resize replay accepted changed canonical old quota fence")
	}
}

func TestJuiceFSAttachmentReceiptsRequireAndFenceAttachEpoch(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	payload := json.RawMessage(`{"operationId":"op_attach_epoch","attachmentId":"att_safe","volumeId":"vol_safe","organizationId":"org_safe","sandboxId":"sbx_safe","mountPath":"/data","subpath":".","mode":"rw","quotaBytes":1073741824,"inodeQuota":1000,"volumeGeneration":7,"attachEpoch":4,"namespaceFingerprint":"` + strings.Repeat("a", 64) + `"}`)
	if err := juicefsPersistOperationIntent("volume.juicefs_attach", payload); err != nil {
		t.Fatal(err)
	}
	result := map[string]any{"attachmentId": "att_safe", "volumeId": "vol_safe", "organizationId": "org_safe", "volumeGeneration": "7", "attachEpoch": int64(4), "guestVerified": true}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_attach", payload, result); err != nil {
		t.Fatal(err)
	}
	if _, ok := juicefsReceiptReplay("volume.juicefs_attach", payload); !ok {
		t.Fatal("same attachment epoch did not replay")
	}
	changed := json.RawMessage(strings.Replace(string(payload), `"attachEpoch":4`, `"attachEpoch":5`, 1))
	if _, ok := juicefsReceiptReplay("volume.juicefs_attach", changed); ok {
		t.Fatal("attachment replay accepted a delayed epoch")
	}
	missing := json.RawMessage(strings.Replace(string(payload), `,"attachEpoch":4`, "", 1))
	if err := juicefsPersistOperationIntent("volume.juicefs_detach", missing); err == nil {
		t.Fatal("attachment operation accepted a missing epoch")
	}
	wrongResult := map[string]any{"attachmentId": "att_safe", "volumeId": "vol_safe", "attachEpoch": int64(5), "guestVerified": true}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_attach", payload, wrongResult); err == nil {
		t.Fatal("completion receipt accepted a different attach epoch")
	}
}

func TestJuiceFSPostEffectUncertaintyIsTypedAndRetryable(t *testing.T) {
	err := juicefsPostEffectUncertain("volume quota readback", errors.New("injected verification loss"))
	if !juicefsIsPostEffectUncertain(err) {
		t.Fatal("post-effect fault was not preserved as typed uncertainty")
	}
	if strings.Contains(err.Error(), "injected") {
		t.Fatal("post-effect error exposed an underlying command detail")
	}
	wrapped := fmt.Errorf("dispatcher: %w", err)
	if !juicefsIsPostEffectUncertain(wrapped) {
		t.Fatal("wrapped post-effect fault lost retryable classification")
	}
	if !strings.Contains(srcOf(t, "main.go"), "juicefsIsPostEffectUncertain(juicefsOperationErr)") {
		t.Fatal("host command completion does not convert typed uncertainty into retryable status")
	}
}

func TestJuiceFSVolumeDeleteQuotaRemovalFenceIsTypedAndDoesNotLeakPath(t *testing.T) {
	canonicalPath := "/organizations/org_safe/volumes/vol_safe"
	err := juicefsQuotaRemovalOutputProven([]byte("quota still configured for "+canonicalPath), canonicalPath, "JuiceFS quota remains after volume directory deletion")
	if !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("retained deleted-volume quota was not fenced as uncertain: %v", err)
	}
	if strings.Contains(err.Error(), canonicalPath) {
		t.Fatalf("quota-removal fence leaked canonical path: %q", err)
	}
	if cause := errors.Unwrap(err); cause == nil || cause.Error() != "JuiceFS quota remains after volume directory deletion" {
		t.Fatalf("unexpected retained-volume quota invariant: %v", cause)
	}
	if err := juicefsQuotaRemovalOutputProven([]byte("no matching quota"), canonicalPath, "JuiceFS quota remains after volume directory deletion"); err != nil {
		t.Fatalf("absent deleted-volume quota did not pass readback: %v", err)
	}
	deleteSource := srcOf(t, "juicefs_delete_recovery.go")
	deleteBody := funcBody(t, deleteSource, "func juicefsRunVolumeDelete(")
	quotaDelete := strings.Index(deleteBody, "deleteErr := runtime.quotaDelete")
	quotaVerify := strings.Index(deleteBody, "if err := runtime.quotaRemoved(c, p); err != nil")
	rmrIdx := strings.Index(deleteBody, "removeErr := runtime.remove")
	absent := strings.Index(deleteBody, "absent, err = runtime.absent")
	stateRemoval := strings.Index(deleteBody, "juicefsForgetDeletedVolumeCache")
	if quotaDelete < 0 || quotaVerify < quotaDelete || rmrIdx < quotaVerify || absent < rmrIdx || stateRemoval < absent {
		// Clear and prove the quota absent while its directory still resolves,
		// before rmr. The final post-rmr check accepts only proven absence or
		// the narrowly typed unresolvable-path result, never arbitrary errors.
		t.Fatal("volume delete does not clear the quota while its directory still resolves, before rmr and absence proof")
	}
	// The local attachment checks cannot see a sibling host's writer, so the
	// shared-filesystem fence has to be consulted before anything is removed.
	fence := strings.Index(deleteBody, "runtime.fences")
	rmr := strings.Index(deleteBody, "runtime.remove")
	if fence < 0 || rmr < 0 || fence > rmr {
		t.Fatal("volume delete can destroy a volume before the cross-host read-write attachment fence is proven")
	}
	if !strings.Contains(deleteSource, "juicefsVolumeHasRWAttachmentMarker(c, p.OrganizationID, p.VolumeID, hostID, true)") {
		t.Fatal("delete runtime does not check the shared writer marker")
	}
	attachBody := funcBody(t, srcOf(t, "juicefs_volumes.go"), "func attachJuiceFSVolumeWithRootRecovery(")
	publish := strings.Index(attachBody, "juicefsWriteRWAttachmentMarker")
	bind := strings.Index(attachBody, "bindJuiceFSConfinedExport")
	if publish < 0 || bind < 0 || publish > bind {
		t.Fatal("a read-write attachment can export a volume before its cross-host fence is published")
	}
	// Deletion is gated on a control-plane lease like every other destructive
	// operation. The refusal happens before any host configuration is read, so
	// this exercises the real entry point rather than a source shape.
	leaseless := juicefsVolumeRequest{
		VolumeID: "vol_lease", OrganizationID: "org_lease", NamespaceFingerprint: strings.Repeat("a", 64),
		OperationID: "op_lease", QuotaBytes: 1 << 30, InodeQuota: 1000, VolumeGeneration: "4",
	}
	if err := deleteJuiceFSVolume(leaseless); err == nil || !strings.Contains(err.Error(), "delete lease") {
		t.Fatalf("volume delete ran without a control-plane lease: %v", err)
	}
	mismatched := leaseless
	mismatched.DeleteLeaseID = "op_other"
	if err := deleteJuiceFSVolume(mismatched); err == nil || !strings.Contains(err.Error(), "delete lease") {
		t.Fatalf("volume delete accepted a lease from a different operation: %v", err)
	}
	unsafe := leaseless
	unsafe.DeleteLeaseID, unsafe.OperationID = "../escape", "../escape"
	if err := deleteJuiceFSVolume(unsafe); err == nil {
		t.Fatal("volume delete accepted an unsafe delete lease")
	}
	finalizeBody := funcBody(t, srcOf(t, "juicefs_volumes.go"), "func juicefsFinalizeDetachedAttachment(")
	proven := strings.Index(finalizeBody, "juicefsDetachTransportAbsent")
	retract := strings.Index(finalizeBody, "juicefsDetachRemoveMarker")
	if proven < 0 || retract < 0 || retract < proven {
		t.Fatal("detach retracts the cross-host fence before local attachment absence is proven")
	}
}

// TestJuiceFSCommandFailureClassificationIsBoundedAndUnlogged proves the
// juicefsCommand classification fix: an unresolvable-path failure must be
// distinguishable from every other command failure, while the classified
// error string stays fixed and small -- it never repeats the raw CLI output
// (which can carry a canonical path or, in principle, other command detail).
func TestJuiceFSCommandFailureClassificationIsBoundedAndUnlogged(t *testing.T) {
	for _, out := range []string{
		"resolve dir: no such file or directory",
		"open /orgs/org_x/volumes/vol_x/live: no such file",
		"path not found",
		"target does not exist",
	} {
		if juicefsClassifyCommandFailure([]byte(out)) != juicefsCommandFailureNotFound {
			t.Fatalf("failure output %q was not classified as an unresolvable path", out)
		}
	}
	for _, out := range []string{"connection refused", "context deadline exceeded", "permission denied", ""} {
		if juicefsClassifyCommandFailure([]byte(out)) == juicefsCommandFailureNotFound {
			t.Fatalf("failure output %q was wrongly classified as an unresolvable path", out)
		}
	}
	notFound := &juicefsCommandError{class: juicefsCommandFailureNotFound}
	if !juicefsCommandFailureIsNotFound(notFound) {
		t.Fatal("a not-found classified command error was not recognized")
	}
	if !juicefsCommandFailureIsNotFound(fmt.Errorf("wrapped: %w", notFound)) {
		t.Fatal("juicefsCommandFailureIsNotFound lost the classification through fmt.Errorf wrapping")
	}
	unknown := &juicefsCommandError{class: juicefsCommandFailureUnknown}
	if juicefsCommandFailureIsNotFound(unknown) {
		t.Fatal("an unknown-classified command error was misreported as not-found")
	}
	if juicefsCommandFailureIsNotFound(errors.New("plain error")) {
		t.Fatal("an untyped error was misreported as not-found")
	}
	for _, secret := range []string{"postgres://", "password", "bucket.example", "access_key", "/orgs/org_x"} {
		if strings.Contains(notFound.Error(), secret) || strings.Contains(unknown.Error(), secret) {
			t.Fatalf("classified command error leaked %q", secret)
		}
	}
	if !strings.Contains(funcBody(t, srcOf(t, "juicefs_volumes.go"), "func juicefsQuotaPathRemovedWithInvariant("), "juicefsCommandFailureIsNotFound(err)") {
		t.Fatal("skip-trash quota readback does not accept an unresolvable path as proof of absence")
	}
}

// TestJuiceFSDeleteQuotaRunsBeforeSkipTrashEverywhere proves the Fix 3
// reordering landed on every skip-trash delete path, not just the volume
// delete covered above: the actual `quota delete` (juicefsDeleteQuotaPath /
// juicefsVolumeQuotaDelete) and its verification must both run while the
// target directory still resolves, strictly before the rmr that removes it.
func TestJuiceFSDeleteQuotaRunsBeforeSkipTrashEverywhere(t *testing.T) {
	snapshotSource := srcOf(t, "juicefs_snapshot_delete_recovery.go")
	snapshotBody := funcBody(t, snapshotSource, "func juicefsRemoveSnapshotDeletePath(")
	deleteCall := strings.Index(snapshotBody, "deleteErr := ops.quotaDelete")
	verifyCall := strings.Index(snapshotBody, "if err := ops.quotaRemoved")
	rmrCall := strings.Index(snapshotBody, "removeErr := ops.remove")
	if deleteCall < 0 || verifyCall < deleteCall || rmrCall < verifyCall {
		t.Fatal("snapshot path cleanup does not prove quota removal before rmr")
	}
	if !strings.Contains(snapshotSource, "quotaDelete: juicefsDeleteQuotaPath") || !strings.Contains(snapshotSource, "remove: juicefsRmrSkipTrash") {
		t.Fatal("snapshot path runtime does not use confined quota removal and skip-trash cleanup")
	}

	git := srcOf(t, "juicefs_git.go")
	projectBody := funcBody(t, git, "func juicefsGitProjectDelete(")
	deleteIdx := strings.Index(projectBody, "juicefsDeleteQuotaPath(c, internalPath)")
	rmrIdx := strings.Index(projectBody, "juicefsRmrSkipTrashRelative(c, parts)")
	if deleteIdx < 0 || rmrIdx < 0 || deleteIdx > rmrIdx {
		t.Fatal("Git project delete does not clear the quota before its skip-trash rmr")
	}
}

// TestJuiceFSSandboxDeleteForgetsAttachmentLocalStateEvenWithoutFence proves
// the sandbox.delete residue fix: local attachment state (export/base
// directory and the durable state JSON) is forgotten for the deleted
// sandbox's attachments even when the cross-host fence step itself cannot
// run (no host configuration here) -- the fence retraction failing must
// never re-strand the local records it would otherwise have cleaned up, and
// must still surface as a retryable error rather than being swallowed.
func TestJuiceFSSandboxDeleteRetainsRetryIdentityUntilFenceRemoved(t *testing.T) {
	oldScopes := juicefsAttachmentScopes
	juicefsAttachmentScopes = func(string) ([]string, error) { return nil, nil }
	t.Cleanup(func() { juicefsAttachmentScopes = oldScopes })
	oldRoot := juicefsAttachmentRoot
	juicefsAttachmentRoot = t.TempDir()
	t.Cleanup(func() { juicefsAttachmentRoot = oldRoot })
	t.Setenv("PT_JUICEFS_ENVIRONMENT", "") // deterministic: config unavailable

	meta := juicefsAttachmentMeta{
		AttachmentID: "att_sbx_delete", VolumeID: "vol_sbx_delete", OrganizationID: "org_sbx_delete",
		SandboxID: "sbx_delete_me", MountPath: "/data", Subpath: "workspaces/x", Mode: "rw",
		NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", AttachEpoch: 1,
	}
	m := &juicefsVolumeMount{meta: meta, export: filepath.Join(juicefsAttachmentRoot, meta.AttachmentID, "export"), done: make(chan struct{})}
	if err := os.MkdirAll(m.export, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSAttachmentState(m, "replay_required", "transport recovery failed; replay required"); err != nil {
		t.Fatal(err)
	}
	// No in-memory juicefsVolumes entry: this mirrors the common case where
	// the sandbox was already stopped (deactivateJuiceFSVolumesForSandboxAfterGuestDeath
	// already ran) before delete was ever dispatched.
	err := removeJuiceFSVolumeMetadataForSandbox(meta.SandboxID)
	if err == nil {
		t.Fatal("cleanup without host configuration silently dropped the RW fence retraction")
	}
	if !strings.Contains(err.Error(), meta.AttachmentID) {
		t.Fatalf("cleanup failure did not identify the attachment: %v", err)
	}
	if _, statErr := os.Stat(m.export); !os.IsNotExist(statErr) {
		t.Fatalf("attachment export was not removed despite the later fence failure: err=%v", statErr)
	}
	if _, statErr := os.Stat(juicefsAttachmentStatePath(meta.AttachmentID)); statErr != nil {
		t.Fatalf("attachment retry identity was lost after fence failure: err=%v", statErr)
	}
	if _, ok := juicefsVolumes.Load(meta.AttachmentID); ok {
		t.Fatal("attachment was not forgotten from the in-memory table")
	}
	// A sandbox with no matching attachments must be a clean no-op.
	if err := removeJuiceFSVolumeMetadataForSandbox("sbx_unrelated"); err != nil {
		t.Fatalf("cleanup for a sandbox with no attachments was not a no-op: %v", err)
	}
}

// TestJuiceFSSandboxDeleteResidueFixIsWiredAndScopedToDelete is a structural
// guard: the new cleanup must be reachable from sandbox.delete
// (removeSandboxLocalArtifacts), must retract the fence only after local
// state is gone, and must never be called from the stop/guest-death path --
// getting that last part wrong breaks every stop/start cycle, because that
// path's entire point is to preserve the attachment for reattachment at the
// same epoch.
func TestJuiceFSSandboxDeleteResidueFixIsWiredAndScopedToDelete(t *testing.T) {
	if !strings.Contains(funcBody(t, srcOf(t, "main.go"), "func removeSandboxLocalArtifacts("), "removeJuiceFSVolumeMetadataForSandbox(sandboxID)") {
		t.Fatal("sandbox.delete does not clean up JuiceFS attachment metadata")
	}
	cleanupBody := funcBody(t, srcOf(t, "juicefs_volumes.go"), "func removeJuiceFSAttachmentForSandboxDelete(")
	base := strings.Index(cleanupBody, "juicefsRemoveAttachmentBase(")
	stateRemoval := strings.Index(cleanupBody, "juicefsRemoveAttachmentState(meta.AttachmentID)")
	fence := strings.Index(cleanupBody, "juicefsDetachRemoveMarker(")
	if base < 0 || fence < base || stateRemoval < fence {
		t.Fatal("sandbox-delete must remove transport before the marker and retain retry identity until marker cleanup succeeds")
	}
	deathBody := funcBody(t, srcOf(t, "juicefs_volumes.go"), "func deactivateJuiceFSVolumesForSandboxAfterGuestDeath(")
	for _, forbidden := range []string{"removeJuiceFSVolumeMetadataForSandbox", "removeJuiceFSAttachmentForSandboxDelete", "juicefsRemoveRWAttachmentMarker"} {
		if strings.Contains(deathBody, forbidden) {
			t.Fatalf("the stop/guest-death path must never run delete-only JuiceFS cleanup, found %q", forbidden)
		}
	}
}

func TestJuiceFSAttachmentIdentityToleratesOnlineQuotaResize(t *testing.T) {
	before := juicefsAttachmentMeta{
		AttachmentID: "att_resize", VolumeID: "vol_resize", OrganizationID: "org_resize", SandboxID: "sbx_resize",
		MountPath: "/data", Subpath: "project", Mode: "rw", NamespaceFingerprint: strings.Repeat("a", 64),
		QuotaBytes: 2 << 30, InodeQuota: 2000, VolumeGeneration: "7", AttachEpoch: 3, OperationID: "op_attach",
	}
	after := before
	after.QuotaBytes, after.InodeQuota, after.OperationID = 1<<30, 1000, "op_resize"
	if !juicefsAttachmentIdentityMatches(before, after) {
		t.Fatal("a resized live quota changed attachment authority")
	}
	changed := after
	changed.Subpath = "other"
	if juicefsAttachmentIdentityMatches(before, changed) {
		t.Fatal("subpath change was accepted as the same attachment")
	}
	p := juicefsDetachRequest{juicefsVolumeRequest: juicefsVolumeRequest{
		VolumeID: after.VolumeID, OrganizationID: after.OrganizationID, NamespaceFingerprint: after.NamespaceFingerprint,
		QuotaBytes: after.QuotaBytes, InodeQuota: after.InodeQuota, VolumeGeneration: after.VolumeGeneration, OperationID: "op_detach",
	}, AttachmentID: after.AttachmentID, SandboxID: after.SandboxID, MountPath: after.MountPath, AttachEpoch: after.AttachEpoch}
	if !juicefsDetachStateMatchesRequest(juicefsAttachmentState{Meta: before}, p) {
		t.Fatal("resize then detach rejected an otherwise exact attachment epoch")
	}
}

func TestJuiceFSPersistedAttachmentInventoryAcceptsPairedExportAndRejectsLooseDirectory(t *testing.T) {
	oldRoot := juicefsAttachmentRoot
	juicefsAttachmentRoot = t.TempDir()
	t.Cleanup(func() { juicefsAttachmentRoot = oldRoot })
	state := juicefsAttachmentState{Meta: juicefsAttachmentMeta{
		AttachmentID: "attachment_inventory", VolumeID: "volume_inventory", OrganizationID: "org_inventory",
		SandboxID: "sandbox_inventory", MountPath: "/data", Subpath: ".", Mode: "rw",
		NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", AttachEpoch: 1,
	}, RootMountGeneration: "101\x00fuse", RecoveryState: "active"}
	if err := os.MkdirAll(filepath.Join(juicefsAttachmentRoot, state.Meta.AttachmentID, "export"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(state.Meta.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	states, err := juicefsPersistedAttachmentStates()
	if err != nil || len(states) != 1 {
		t.Fatalf("valid paired attachment inventory was rejected: states=%#v err=%v", states, err)
	}
	if mismatch, previous := juicefsAttachmentInventoryGenerationMismatch(states, "101\x00fuse"); mismatch || previous != "" {
		t.Fatalf("same-generation paired attachment would create a false root incident: mismatch=%v previous=%q", mismatch, previous)
	}
	if err := os.Mkdir(filepath.Join(juicefsAttachmentRoot, "attachment_loose"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsPersistedAttachmentStates(); err == nil {
		t.Fatal("unpaired attachment directory was accepted as a safe inventory")
	}
}

func TestJuiceFSRootRecoveryIncidentKeepsRawAttachmentInventoryIncomplete(t *testing.T) {
	oldQuotaRoot, oldTransportRoot := juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot
	oldGitRoot, oldIncidentRoot := juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot
	base := t.TempDir()
	juicefsQuotaRecoveryStateRoot = filepath.Join(base, "quota")
	juicefsRootRecoveryStateRoot = filepath.Join(base, "transport")
	juicefsGitQuotaRecoveryStateRoot = filepath.Join(base, "git")
	juicefsRootRecoveryIncidentStateRoot = filepath.Join(base, "incidents")
	t.Cleanup(func() {
		juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot = oldQuotaRoot, oldTransportRoot
		juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot = oldGitRoot, oldIncidentRoot
	})
	const incident = "incident_inventory_incomplete"
	if err := juicefsWriteRootRecoveryIncident(incident, "100", "101", false); err != nil {
		t.Fatal(err)
	}
	// A later clean scan cannot erase prior evidence that the raw attachment
	// inventory was incomplete at the root-loss boundary.
	if err := juicefsWriteRootRecoveryIncident(incident, "100", "101", true); err != nil {
		t.Fatal(err)
	}
	var state juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(incident), &state); err != nil {
		t.Fatal(err)
	}
	if state.RootTransportRecoveryManifestComplete {
		t.Fatal("an incomplete raw attachment inventory was republished as complete")
	}
}

func TestJuiceFSRepeatedRootLossMintsNewIncidentOnlyAfterDurableAcknowledgement(t *testing.T) {
	oldQuotaRoot, oldTransportRoot := juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot
	oldGitRoot, oldIncidentRoot := juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot
	base := t.TempDir()
	juicefsQuotaRecoveryStateRoot = filepath.Join(base, "quota")
	juicefsRootRecoveryStateRoot = filepath.Join(base, "transport")
	juicefsGitQuotaRecoveryStateRoot = filepath.Join(base, "git")
	juicefsRootRecoveryIncidentStateRoot = filepath.Join(base, "incidents")
	t.Cleanup(func() {
		juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot = oldQuotaRoot, oldTransportRoot
		juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot = oldGitRoot, oldIncidentRoot
	})
	juicefsRootMountState.Lock()
	oldIncident, oldFenced, oldRecovering := juicefsRootMountState.incidentID, juicefsRootMountState.fenced, juicefsRootMountState.recovering
	juicefsRootMountState.incidentID, juicefsRootMountState.fenced, juicefsRootMountState.recovering = "incident_first_loss", true, false
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.incidentID, juicefsRootMountState.fenced, juicefsRootMountState.recovering = oldIncident, oldFenced, oldRecovering
		juicefsRootMountState.Unlock()
	})
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath("incident_first_loss"), juicefsRootRecoveryIncidentState{IncidentID: "incident_first_loss", State: "required"}); err != nil {
		t.Fatal(err)
	}
	if juicefsClearRecoveryIncidentIfAllAcknowledged() {
		t.Fatal("unacknowledged incident cleared the cached root-loss epoch")
	}
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath("incident_first_loss"), juicefsRootRecoveryIncidentState{IncidentID: "incident_first_loss", State: "acknowledged"}); err != nil {
		t.Fatal(err)
	}
	if !juicefsClearRecoveryIncidentIfAllAcknowledged() {
		t.Fatal("fully acknowledged incident did not clear the cached root-loss epoch")
	}
	if next := juicefsRecoveryIncidentForRoot("202"); next == "incident_first_loss" || next == "" {
		t.Fatalf("second root loss reused acknowledged incident: %q", next)
	}
}

func TestJuiceFSRootRecoveryAttachReceiptBindsV0IncidentLeaseAndEpoch(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	payload := json.RawMessage(`{"operationId":"op_recovery_attach","incidentId":"incident_recovery_attach","previousRootGeneration":"41","rootGeneration":"42","agentGeneration":"agent_recovery_attach","quotaRepairLeaseId":"lease_recovery_attach","attachmentId":"attachment_recovery_attach","volumeId":"volume_recovery_attach","organizationId":"org_recovery_attach","sandboxId":"sandbox_recovery_attach","mountPath":"/data","subpath":".","mode":"rw","quotaBytes":1073741824,"inodeQuota":10,"volumeGeneration":7,"attachEpoch":2,"namespaceFingerprint":"` + strings.Repeat("b", 64) + `"}`)
	if err := juicefsPersistOperationIntent("volume.juicefs_root_recovery_attach", payload); err != nil {
		t.Fatal(err)
	}
	result := map[string]any{"attachmentId": "attachment_recovery_attach", "volumeId": "volume_recovery_attach", "organizationId": "org_recovery_attach", "volumeGeneration": "7", "attachEpoch": int64(2), "incidentId": "incident_recovery_attach", "quotaRepairLeaseId": "lease_recovery_attach", "guestVerified": true, "recoveryAttached": true}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_root_recovery_attach", payload, result); err != nil {
		t.Fatal(err)
	}
	if got, ok := juicefsReceiptReplay("volume.juicefs_root_recovery_attach", payload); !ok || got["recoveryAttached"] != true {
		t.Fatalf("exact recovery-owned attach did not replay: %#v ok=%v", got, ok)
	}
	changed := json.RawMessage(strings.Replace(string(payload), `"quotaRepairLeaseId":"lease_recovery_attach"`, `"quotaRepairLeaseId":"lease_other"`, 1))
	if _, ok := juicefsReceiptReplay("volume.juicefs_root_recovery_attach", changed); ok {
		t.Fatal("recovery-owned attach replay accepted a different root-recovery lease")
	}
	peerPayload := json.RawMessage(strings.Replace(string(payload), "op_recovery_attach", "op_peer_recovery_attach", 1))
	if err := juicefsPersistOperationIntent("volume.juicefs_recovery_attach", peerPayload); err != nil {
		t.Fatal(err)
	}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_recovery_attach", peerPayload, result); err != nil {
		t.Fatal(err)
	}
	if got, ok := juicefsReceiptReplay("volume.juicefs_recovery_attach", peerPayload); !ok || got["recoveryAttached"] != true {
		t.Fatalf("peer recovery attach did not replay: %#v ok=%v", got, ok)
	}
	mainSrc := srcOf(t, "main.go")
	for _, required := range []string{"case \"volume.juicefs_root_recovery_attach\"", "case \"volume.juicefs_recovery_attach\"", "attachJuiceFSRootRecoveryAttachment(p)", "attachJuiceFSPeerRecoveryAttachment(p)", "attachJuiceFSVolume(p)"} {
		if !strings.Contains(mainSrc, required) {
			t.Fatalf("recovery-owned/peer attach or ordinary ready-gated attach dispatch is missing %q", required)
		}
	}
}

func TestJuiceFSInMemoryAttachReplayRequiresDurableTransportProof(t *testing.T) {
	src := srcOf(t, "juicefs_volumes.go")
	ordinary := funcBody(t, src, "func attachJuiceFSVolumeWithRootRecovery(")
	for _, required := range []string{"readJuiceFSAttachmentState(meta.AttachmentID)", `state.RecoveryState != "active"`, "juicefsProvePersistedAttachmentTransport(state, meta.Mode == \"ro\", \"active\")", `juicefsPostEffectUncertain("attachment replay readback"`} {
		if !strings.Contains(ordinary, required) {
			t.Fatalf("ordinary in-memory attach replay can falsely succeed without %q", required)
		}
	}
	prepare := funcBody(t, src, "func juicefsPrepareRootRecoveryAttach(")
	for _, required := range []string{"juicefsRecoveryAttachmentTransportActive(p.juicefsAttachmentMeta)", `juicefsPostEffectUncertain("recovery-owned attachment replay readback"`} {
		if !strings.Contains(prepare, required) {
			t.Fatalf("root/peer in-memory recovery replay can falsely succeed without %q", required)
		}
	}
	// `replay_required` is the exact state the same-process virtiofsd
	// supervisor persists after a daemon dies while its map entry survives.
	if !strings.Contains(src, `juicefsMarkRecovery(m, "replay_required"`) {
		t.Fatal("test no longer covers same-process daemon-loss replay state")
	}
}

func TestJuiceFSFilesystemNameUsesCEGrammar(t *testing.T) {
	for _, name := range []string{"pt-dev-jfs", "a0b", strings.Repeat("a", 63)} {
		if !juicefsFilesystemNameValid(name) {
			t.Fatalf("valid CE filesystem name %q was rejected", name)
		}
	}
	for _, name := range []string{"ab", "A0b", "pt_dev", "-bad", "bad-", strings.Repeat("a", 64)} {
		if juicefsFilesystemNameValid(name) {
			t.Fatalf("invalid CE filesystem name %q was accepted", name)
		}
	}
}

func TestJuiceFSAttachmentRollbackNeverRecursesIntoAStillMountedExport(t *testing.T) {
	base := t.TempDir()
	export := filepath.Join(base, "export")
	if err := os.Mkdir(export, 0o700); err != nil {
		t.Fatal(err)
	}
	tenantFile := filepath.Join(export, "tenant-data")
	if err := os.WriteFile(tenantFile, []byte("must-survive"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRemoveAttachmentBase(base, export); err == nil {
		t.Fatal("non-empty export was recursively removed")
	}
	if got, err := os.ReadFile(tenantFile); err != nil || string(got) != "must-survive" {
		t.Fatalf("attachment cleanup traversed export contents: data=%q err=%v", got, err)
	}

	oldState, oldUnmount := juicefsAttachmentExportMountState, juicefsAttachmentExportUnmount
	juicefsAttachmentExportMountState = func(string) (string, string, bool, error) { return "none", "", true, nil }
	juicefsAttachmentExportUnmount = func(string) error { return errors.New("injected unmount failure") }
	t.Cleanup(func() {
		juicefsAttachmentExportMountState, juicefsAttachmentExportUnmount = oldState, oldUnmount
	})
	if err := juicefsRemoveAttachmentBase(base, export); err == nil {
		t.Fatal("unconfirmed export unmount was accepted")
	}
	if got, err := os.ReadFile(tenantFile); err != nil || string(got) != "must-survive" {
		t.Fatalf("unmount failure cleanup removed tenant contents: data=%q err=%v", got, err)
	}
	states := 0
	juicefsAttachmentExportMountState = func(string) (string, string, bool, error) {
		states++
		return "none", "", states == 1, nil
	}
	if err := juicefsEnsureAttachmentExportAbsent(export); err != nil {
		t.Fatalf("lost unmount response with mountinfo-proven absence did not converge: %v", err)
	}
	if !strings.Contains(srcOf(t, "juicefs_volumes.go"), "os.RemoveAll(base)") {
		return
	}
	t.Fatal("attachment rollback still uses recursive base removal")
}

func TestJuiceFSDetachPostGuestUnmountErrorsStayFenced(t *testing.T) {
	body := funcBody(t, srcOf(t, "juicefs_volumes.go"), "func detachJuiceFSVolume(")
	for _, required := range []string{
		`juicefsPostEffectUncertain("attachment detach host flush"`,
		`juicefsPostEffectUncertain("attachment detach device removal"`,
		`juicefsPostEffectUncertain("attachment detach transport stop"`,
		`juicefsPostEffectUncertain("attachment detach export cleanup"`,
		`juicefsPostEffectUncertain("attachment detach durable evidence"`,
		"juicefsFinalizeDetachedAttachment(p)",
	} {
		if !strings.Contains(body, required) {
			t.Fatalf("detach lacks post-effect fence %q", required)
		}
	}
	if strings.Contains(body, "os.RemoveAll(") {
		t.Fatal("detach recursively removes a per-attachment base")
	}
}

func TestJuiceFSCheckpointBarrierKeepsGuestMountAndRequiresExactFreezeIdentity(t *testing.T) {
	src := srcOf(t, "juicefs_volumes.go")
	quiesce := funcBody(t, src, "func checkpointQuiesceJuiceFSAttachment(")
	for _, required := range []string{
		"juicefsGuestCheckpointFreeze(p.SandboxID, p.MountPath, true)",
		"remountJuiceFSExportReadOnly(m.export, true)",
		"juicefsSyncFS(m.export)",
		"juicefsGuestMountPresent(p.SandboxID, p.MountPath)",
		`juicefsCheckpointQuiesceStateFor(p, "quiesced")`,
	} {
		if !strings.Contains(quiesce, required) {
			t.Fatalf("checkpoint quiesce lacks required barrier %q", required)
		}
	}
	if strings.Contains(quiesce, "juicefsUnmountGuestIfMounted") || strings.Contains(quiesce, "detachJuiceFSVolume") {
		t.Fatal("checkpoint quiesce falls back to guest unmount/detach")
	}
	recoverySrc := srcOf(t, "juicefs_checkpoint_recovery.go")
	resume := funcBody(t, recoverySrc, "func checkpointResumeJuiceFSAttachmentWith(")
	if strings.Contains(resume, "juicefsUnmountGuestIfMounted") || !strings.Contains(resume, "ops.remount(export, false)") || !strings.Contains(resume, "ops.thaw(p)") || strings.Index(resume, "ops.remount(export, false)") > strings.Index(resume, "ops.thaw(p)") {
		t.Fatal("checkpoint resume does not preserve the mounted guest filesystem")
	}
	for _, required := range []string{
		"ops.transport(attachment, ro)",
		"ops.transport(attachment, false)",
		"ops.writesAllowed(p, attachment)",
		"checkpoint resume final transport",
	} {
		if !strings.Contains(resume, required) {
			t.Fatalf("checkpoint resume lacks synchronous adopted-transport proof %q", required)
		}
	}
	// The export clause lives in its own helper, so read both bodies: this keeps
	// checking that EVERY link is proven rather than where it happens to be
	// written, and a further split cannot quietly drop one.
	resumeProof := funcBody(t, src, "func juicefsProvePersistedAttachmentTransport(") +
		funcBody(t, src, "func juicefsProveHostTransportExport(")
	for _, required := range []string{
		"readJuiceFSAttachmentState", "sharedVolumeRecordedProcessAlive", "juicefsAttachmentScopeGone", "os.Lstat(socket)",
		"juicefsCHDevicePresent", "juicefsGuestMountPresent", "juicefsAttachmentExportMountState", "juicefsExportReadOnly",
	} {
		if !strings.Contains(resumeProof, required) {
			t.Fatalf("checkpoint resume liveness proof lacks %q", required)
		}
	}
	supervision := funcBody(t, recoverySrc, "func juicefsCheckpointRestoreSupervision(")
	if !strings.Contains(resume, "juicefsCheckpointRestoreSupervision(p.AttachmentID)") || !strings.Contains(supervision, "go juicefsSuperviseAdoptedVirtiofs(m)") || !strings.Contains(supervision, "!m.adoptedWatching") {
		t.Fatal("checkpoint resume does not restore liveness supervision for an adopted virtiofsd")
	}
	if !strings.Contains(resume, "juicefsCheckpointTerminal(state)") || strings.Index(resume, "ops.transport(attachment, ro)") > strings.Index(resume, "needThaw :=") {
		t.Fatal("same-operation checkpoint resume replay bypasses positive transport proof")
	}
	reconstruct := funcBody(t, src, "func juicefsReconstructStartedOperation(")
	for _, required := range []string{"checkpointResumeJuiceFSAttachment(p)", "QuiesceOperationID: r.QuiesceOperationID", "juicefsProvePersistedAttachmentTransport(state, r.Mode == \"ro\""} {
		if !strings.Contains(reconstruct, required) {
			t.Fatalf("lost-response reconstruction bypasses shared transport proof %q", required)
		}
	}
	watcher := funcBody(t, src, "func juicefsSuperviseAdoptedVirtiofs(")
	if !strings.Contains(watcher, "juicefsRecordAdoptedTransportLoss(m)") {
		t.Fatal("post-resume adopted daemon loss remains host-local and CP-invisible")
	}
	loss := funcBody(t, src, "func juicefsRecordAdoptedTransportLoss(")
	for _, required := range []string{"juicefsRootMountState.fenced = true", "juicefsMarkQuotaRepairRequiredForIncident", "juicefsWriteRootTransportRecovery", "juicefsWriteRootRecoveryIncident"} {
		if !strings.Contains(loss, required) {
			t.Fatalf("adopted daemon loss does not fail closed through recovery contracts: %q", required)
		}
	}
	payload := `{"operationId":"op_checkpoint_quiesce","checkpointLeaseId":"lease_checkpoint","attachmentId":"att_checkpoint","volumeId":"volume_checkpoint","organizationId":"org_checkpoint","volumeGeneration":5,"quotaBytes":1073741824,"inodeQuota":3,"namespaceFingerprint":"` + strings.Repeat("c", 64) + `","sandboxId":"sandbox_checkpoint","mountPath":"/mnt/checkpoint","subpath":"workspaces/checkpoint","mode":"rw","attachEpoch":9}`
	var request juicefsCheckpointQuiesceRequest
	if err := json.Unmarshal([]byte(payload), &request); err != nil || request.validated() != nil {
		t.Fatalf("valid checkpoint barrier request was rejected: request=%#v err=%v", request, err)
	}
	state := juicefsCheckpointQuiesceStateFor(request, "quiesced")
	if !juicefsCheckpointQuiesceStateMatches(state, request) {
		t.Fatal("checkpoint barrier state did not preserve its exact identity")
	}
	request.Subpath = "other"
	if juicefsCheckpointQuiesceIdentityMatches(state, request) {
		t.Fatal("checkpoint barrier accepted a different guest-export subpath")
	}
}

func TestJuiceFSCheckpointBarrierPrecedesGenericRecoveryAndOnlyAdoptsProvenTransport(t *testing.T) {
	src := srcOf(t, "juicefs_volumes.go")
	recover := funcBody(t, src, "func recoverJuiceFSVolumesForSandbox(")
	barrier := strings.Index(recover, "readJuiceFSCheckpointQuiesceState(attachmentID)")
	guestUnmount := strings.Index(recover, "juicefsUnmountGuestForReplay(sandboxID, state.Meta.MountPath,")
	if barrier < 0 || guestUnmount < 0 || barrier > guestUnmount {
		t.Fatal("generic attachment recovery can unmount before checking the checkpoint barrier")
	}
	for _, required := range []string{
		"!juicefsCheckpointRecoverablePhase(barrier)",
		`"checkpoint_manual_required"`,
		"generationChanged",
		"juicefsAdoptCheckpointQuiescedAttachment(state, barrier",
	} {
		if !strings.Contains(recover, required) {
			t.Fatalf("checkpoint recovery branch lacks safe invariant %q", required)
		}
	}
	adopt := funcBody(t, src, "func juicefsAdoptCheckpointQuiescedAttachment(")
	for _, required := range []string{
		`barrier.State != "quiesced"`,
		"juicefsGuestMountPresent", "juicefsAttachmentExportMountState", "juicefsExportReadOnly",
		"juicefsCHDevicePresent", "juicefsAttachmentScopeGone", "sharedVolumeRecordedProcessAlive", "juicefsVolumes.LoadOrStore",
	} {
		if !strings.Contains(adopt, required) {
			t.Fatalf("checkpoint transport adoption lacks positive proof %q", required)
		}
	}
	for _, forbidden := range []string{"juicefsUnmountGuestIfMounted", "juicefsRemoveStaleCHDevice", "startJuiceFSVirtiofsd", "remountJuiceFSExportReadOnly(m.export, false)"} {
		if strings.Contains(adopt, forbidden) {
			t.Fatalf("checkpoint transport adoption performs unsafe recovery action %q", forbidden)
		}
	}
	watcher := funcBody(t, src, "func juicefsSuperviseAdoptedVirtiofs(")
	for _, required := range []string{"sharedVolumeRecordedProcessAlive", `juicefsMarkRecovery(m, "replay_required"`, "defer close(m.done)"} {
		if !strings.Contains(watcher, required) {
			t.Fatalf("adopted transport watcher lacks liveness fence %q", required)
		}
	}
}

func TestJuiceFSCheckpointPublishCrashHasExactReadbackRecovery(t *testing.T) {
	body := funcBody(t, srcOf(t, "juicefs_volumes.go"), "func snapshotJuiceFSVolume(")
	for _, required := range []string{
		`state.State == "publishing"`,
		"checkpoint published quota reconstruction",
		"checkpoint published summary reconstruction",
		"verifyJuiceFSQuotaPath(c, juicefsVersionInternalPath",
		"juicefsSummaryLogicalUsage(row)",
		"logicalBytes != state.LogicalBytes",
		"inodes != state.Inodes",
		`state.State, state.UpdatedAt = "ready"`,
	} {
		if !strings.Contains(body, required) {
			t.Fatalf("checkpoint publish recovery lacks exact proof %q", required)
		}
	}
}

func TestJuiceFSGitRestoreReplacesUntrackedFilesAndReconstructsCleanTree(t *testing.T) {
	src := srcOf(t, "juicefs_git.go")
	restore := funcBody(t, src, "func juicefsGitRestore(")
	for _, required := range []string{
		`"reset", "--hard", commit`,
		`"clean", "-ffdx"`,
		`"rev-parse", commit+"^{tree}"`,
		`"write-tree"`,
		`"status", "--porcelain=v1", "--ignored"`,
	} {
		if !strings.Contains(restore, required) {
			t.Fatalf("Git restore lacks exact worktree replacement proof %q", required)
		}
	}
	proof := funcBody(t, src, "func juicefsGitWorkspaceReadProof(")
	for _, required := range []string{`if wantHead != ""`, `"write-tree"`, `"status", "--porcelain=v1", "--ignored"`} {
		if !strings.Contains(proof, required) {
			t.Fatalf("lost Git restore receipt proof lacks clean-tree guard %q", required)
		}
	}
}

func TestJuiceFSCompletionErrorsNeverReflectCoordinatesOrSecrets(t *testing.T) {
	unsafe := "open /var/lib/platinum/juicefs/dev/orgs/o/live: postgres://juicefs:password@db.example/juicefs_dev?secret=abc endpoint=https://bucket.example access_key=abc"
	for _, got := range []string{
		juicefsCompletionError("volume.juicefs_attach", unsafe, false),
		juicefsCompletionError("volume.juicefs_attach", unsafe, true),
		juicefsCompletionError("volume.juicefs_status", unsafe, false),
	} {
		for _, forbidden := range []string{"/var/lib/platinum/juicefs", "postgres://", "password", "bucket.example", "access_key", "abc"} {
			if strings.Contains(got, forbidden) {
				t.Fatalf("JuiceFS completion leaked %q in %q", forbidden, got)
			}
		}
	}
	main := srcOf(t, "main.go")
	completion := funcBody(t, main, "func handle(")
	if !strings.Contains(completion, "errMsg = juicefsCompletionError(c.Op, errMsg, juicefsReceiptUncertain)") {
		t.Fatal("JuiceFS command completion does not sanitize failures before CP/log capture")
	}
	// Redaction is the CP boundary, not an excuse to discard the cause. A
	// failing attach/detach/quiesce reported only "JuiceFS command failed" to
	// the control plane AND to the host journal, so there was nowhere left to
	// learn why. The raw error must still reach the root-only agent log.
	// it must be the GATED message, not the optional typed error, which most
	// handlers never set and which therefore printed a bare `<nil>`.
	if !strings.Contains(completion, "failed on this host: %s") ||
		!strings.Contains(completion, "juicefsHostFailureDiagnosis(errMsg, juicefsOperationErr)") {
		t.Fatal("JuiceFS command failures are redacted without keeping the cause in the root-only host journal")
	}
}

func TestJuiceFSAttachmentScopeQueryFailureIsNotAbsenceProof(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	oldScopes := juicefsAttachmentScopes
	juicefsAttachmentScopes = func(string) ([]string, error) { return []string{"pt-svjfs-ptsv-test-1"}, nil }
	t.Cleanup(func() { juicefsAttachmentScopes = oldScopes })
	old := juicefsAttachmentScopeGone
	juicefsAttachmentScopeGone = func(string) (bool, sharedVolumeSystemdScopeState, error) {
		return false, sharedVolumeSystemdScopeState{}, errors.New("injected systemd query failure")
	}
	t.Cleanup(func() { juicefsAttachmentScopeGone = old })
	if err := juicefsProveAttachmentScopeAbsent("att_safe"); err == nil {
		t.Fatal("failed scope query was accepted as virtiofsd absence")
	}
}

func TestJuiceFSArbitraryHostRequestDecodersKeepSafeEvidence(t *testing.T) {
	base := `{"volumeId":"vol_safe","organizationId":"org_safe","quotaBytes":1073741824,"inodeQuota":1000,"volumeGeneration":7,"namespaceFingerprint":"` + strings.Repeat("a", 64) + `","operationId":"op_safe","checkpointLeaseId":"lease_safe"}`
	var checkpoint juicefsSnapshotRequest
	if err := json.Unmarshal([]byte(strings.TrimSuffix(base, "}")+`,"snapshotId":"snap_safe","sourceGeneration":7}`), &checkpoint); err != nil {
		t.Fatal(err)
	}
	if checkpoint.VolumeID != "vol_safe" || checkpoint.OrganizationID != "org_safe" || checkpoint.VolumeGeneration != "7" || checkpoint.SnapshotID != "snap_safe" || checkpoint.CheckpointLeaseID != "lease_safe" {
		t.Fatalf("checkpoint evidence lost: %#v", checkpoint)
	}
	var detach juicefsDetachRequest
	if err := json.Unmarshal([]byte(strings.TrimSuffix(base, "}")+`,"attachmentId":"att_safe","sandboxId":"sbx_safe","mountPath":"/data"}`), &detach); err != nil {
		t.Fatal(err)
	}
	if detach.AttachmentID != "att_safe" || detach.VolumeID != "vol_safe" || detach.NamespaceFingerprint == "" {
		t.Fatalf("detach evidence lost: %#v", detach)
	}
	var restore juicefsRestoreRequest
	if err := json.Unmarshal([]byte(strings.TrimSuffix(base, "}")+`,"sourceVolumeId":"vol_safe","targetVolumeId":"vol_target","snapshotId":"snap_safe","targetGeneration":8,"targetQuotaBytes":2147483648,"targetInodeQuota":2000}`), &restore); err != nil {
		t.Fatal(err)
	}
	if restore.SourceVolumeID != "vol_safe" || restore.TargetVolumeID != "vol_target" || restore.TargetGeneration != 8 || restore.TargetQuotaBytes != 2<<30 || restore.TargetInodeQuota != 2000 {
		t.Fatalf("restore evidence lost: %#v", restore)
	}
}

func TestJuiceFSGitRequestDecodesBoundedProjectQuotaEvidence(t *testing.T) {
	var p juicefsGitRequest
	if err := json.Unmarshal([]byte(`{"workspaceId":"workspace_safe","projectId":"project_safe","organizationId":"org_safe","volumeId":"vol_safe","sandboxId":"sbx_safe","branch":"branch_safe","actorId":"usr_safe","operationId":"op_safe","projectQuotaBytes":1073741824,"projectInodeQuota":100000}`), &p); err != nil {
		t.Fatal(err)
	}
	if p.ProjectQuotaBytes != 1073741824 || p.ProjectInodeQuota != 100000 {
		t.Fatalf("Git project quota evidence was discarded: %#v", p)
	}
}

func TestJuiceFSGitReceiptFencesProjectQuotaOnReplay(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	oldManifestRoot := juicefsGitWriterManifestRoot
	juicefsOperationStateRoot = t.TempDir()
	juicefsGitWriterManifestRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot, juicefsGitWriterManifestRoot = oldRoot, oldManifestRoot })
	base := `{"operationId":"op_git_safe","workspaceId":"workspace_safe","projectId":"project_safe","organizationId":"org_safe","volumeId":"vol_safe","sandboxId":"sbx_safe","branch":"branch_safe","checkpointId":"checkpoint_safe","projectQuotaBytes":1073741824,"projectInodeQuota":100000,"namespaceFingerprint":"` + strings.Repeat("a", 64) + `"}`
	if err := juicefsPersistOperationIntent("volume.juicefs_git_checkpoint", json.RawMessage(base)); err != nil {
		t.Fatal(err)
	}
	result := map[string]any{"workspaceId": "workspace_safe", "projectId": "project_safe", "checkpointId": "checkpoint_safe", "branch": "branch_safe", "commit": strings.Repeat("a", 40), "tree": strings.Repeat("b", 40)}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_git_checkpoint", json.RawMessage(base), result); err != nil {
		t.Fatal(err)
	}
	if _, replayed := juicefsReceiptReplay("volume.juicefs_git_checkpoint", json.RawMessage(base)); !replayed {
		t.Fatal("same Git project quota replay did not return durable receipt")
	}
	changed := strings.Replace(base, `"projectQuotaBytes":1073741824`, `"projectQuotaBytes":2147483648`, 1)
	if _, replayed := juicefsReceiptReplay("volume.juicefs_git_checkpoint", json.RawMessage(changed)); replayed {
		t.Fatal("Git receipt replay accepted changed hidden-project quota")
	}
}

func TestJuiceFSPathValidationRejectsOverlapAndNonCanonicalPaths(t *testing.T) {
	if !juicefsPathBelowRoot("/var/lib/platinum/juicefs/cache/dev") || juicefsPathBelowRoot("/var/lib/platinum/juicefs") || juicefsPathBelowRoot("/var/lib/platinum/juicefs/../escape") {
		t.Fatal("dedicated JuiceFS path boundary accepted an invalid path")
	}
	if !juicefsPathsOverlap("/var/lib/platinum/juicefs/dev", "/var/lib/platinum/juicefs/dev/cache") || juicefsPathsOverlap("/var/lib/platinum/juicefs/cache", "/var/lib/platinum/juicefs/log") {
		t.Fatal("JuiceFS path overlap detector is incorrect")
	}
}

func TestJuiceFSReceiptEnvelopeDoesNotExposeCoordinates(t *testing.T) {
	if juicefsCommandKind("volume.juicefs_snapshot") != "checkpoint" || juicefsCommandKind("volume.juicefs_status") != "" {
		t.Fatal("unexpected receipt command mapping")
	}
	src := srcOf(t, "juicefs_volumes.go")
	for _, forbidden := range []string{"MetaURL string `json:\"metaUrl", "Endpoint string `json:\"endpoint", "CacheDir string `json:\"cacheDir"} {
		if strings.Contains(src, forbidden) {
			t.Fatalf("receipt source exposes coordinate shape %q", forbidden)
		}
	}
}

func TestJuiceFSJoinReceiptSupportsLostResponseButFencesChangedIdentity(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	payload := json.RawMessage(`{"operationId":"op_join_safe","filesystemUuid":"550e8400-e29b-41d4-a716-446655440000","bootstrapFingerprint":"` + strings.Repeat("b", 64) + `"}`)
	if err := juicefsPersistOperationIntent("volume.juicefs_join", payload); err != nil {
		t.Fatal(err)
	}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_join", payload, map[string]any{"filesystemUuid": "550e8400-e29b-41d4-a716-446655440000", "bootstrapConfigFingerprint": strings.Repeat("b", 64)}); err != nil {
		t.Fatal(err)
	}
	if _, replayed := juicefsReceiptReplay("volume.juicefs_join", payload); !replayed {
		t.Fatal("same join operation did not replay its durable result")
	}
	changedUUID := json.RawMessage(`{"operationId":"op_join_safe","filesystemUuid":"660e8400-e29b-41d4-a716-446655440000","bootstrapFingerprint":"` + strings.Repeat("b", 64) + `"}`)
	if err := juicefsPersistOperationIntent("volume.juicefs_join", changedUUID); err == nil {
		t.Fatal("join intent accepted a changed filesystem UUID")
	}
	if _, replayed := juicefsReceiptReplay("volume.juicefs_join", changedUUID); replayed {
		t.Fatal("join replay accepted a changed filesystem UUID")
	}
	changedFP := json.RawMessage(`{"operationId":"op_join_safe","filesystemUuid":"550e8400-e29b-41d4-a716-446655440000","bootstrapFingerprint":"` + strings.Repeat("c", 64) + `"}`)
	if err := juicefsPersistOperationIntent("volume.juicefs_join", changedFP); err == nil {
		t.Fatal("join intent accepted a changed bootstrap fingerprint")
	}
	if _, replayed := juicefsReceiptReplay("volume.juicefs_join", changedFP); replayed {
		t.Fatal("join replay accepted a changed bootstrap fingerprint")
	}
	status, err := juicefsOperationStatus("op_join_safe")
	if err != nil {
		t.Fatal(err)
	}
	if status["kind"] != "join" || status["commandOp"] != "volume.juicefs_join" || status["state"] != "succeeded" {
		t.Fatalf("unsafe join status envelope: %#v", status)
	}
}

func juicefsCHInfoPresentJSON(tags ...string) []byte {
	quoted := make([]string, len(tags))
	for i, tag := range tags {
		quoted[i] = `{"tag":"` + tag + `"}`
	}
	return []byte(`{"config":{"fs":[` + strings.Join(quoted, ",") + `]}}`)
}

func TestJuiceFSFreshGuestAndStaleDeviceCleanupAreDistinguished(t *testing.T) {
	oldInfo, oldRemove := juicefsCHInfo, juicefsCHRemoveDevice
	oldInterval, oldDeadline := juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline
	t.Cleanup(func() {
		juicefsCHInfo, juicefsCHRemoveDevice = oldInfo, oldRemove
		juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = oldInterval, oldDeadline
	})
	juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = time.Millisecond, 200*time.Millisecond
	infoCalls, removeCalls := 0, 0
	juicefsCHInfo = func(string) ([]byte, error) {
		infoCalls++
		return juicefsCHInfoPresentJSON(), nil
	}
	juicefsCHRemoveDevice = func(string, string) ([]byte, error) {
		removeCalls++
		return nil, nil
	}
	if err := juicefsRemoveStaleCHDevice("api", "att_safe"); err != nil {
		t.Fatalf("fresh guest/device absence must be safe: %v", err)
	}
	if infoCalls != 1 || removeCalls != 0 {
		t.Fatalf("fresh absence ran unexpected cleanup: info=%d remove=%d", infoCalls, removeCalls)
	}
	infoCalls, removeCalls = 0, 0
	tag := sharedVolumeTag("att_safe")
	juicefsCHInfo = func(string) ([]byte, error) {
		infoCalls++
		if infoCalls == 1 {
			return juicefsCHInfoPresentJSON(tag), nil
		}
		return juicefsCHInfoPresentJSON(), nil
	}
	if err := juicefsRemoveStaleCHDevice("api", "att_safe"); err != nil {
		t.Fatalf("stale CH device was not safely removed: %v", err)
	}
	if infoCalls != 2 || removeCalls != 1 {
		t.Fatalf("stale device proof did not require remove plus post-check: info=%d remove=%d", infoCalls, removeCalls)
	}
	juicefsCHInfo = func(string) ([]byte, error) { return nil, errors.New("io") }
	if err := juicefsRemoveStaleCHDevice("api", "att_safe"); err == nil {
		t.Fatal("unreadable CH inventory did not fail closed")
	}
}

// TestJuiceFSCHDevicePresentDoesNotSubstringMatch proves the tag list is
// parsed, not substring-matched against the whole info blob: a tag appearing
// inside an unrelated field (a serial number, say) must never read as an
// attached device.
func TestJuiceFSCHDevicePresentDoesNotSubstringMatch(t *testing.T) {
	oldInfo := juicefsCHInfo
	t.Cleanup(func() { juicefsCHInfo = oldInfo })
	tag := sharedVolumeTag("att_substring")
	juicefsCHInfo = func(string) ([]byte, error) {
		return []byte(`{"config":{"fs":[]},"devices":{"serial":"unrelated-` + tag + `-suffix"}}`), nil
	}
	present, err := juicefsCHDevicePresent("api", "att_substring")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if present {
		t.Fatal("a tag appearing outside config.fs[].tag was misread as an attached device")
	}
}

// TestJuiceFSRemoveStaleCHDevicePollsAcrossAsyncHotUnplug proves the fix for
// the detach convergence bug: CH's PCI hot-unplug is asynchronous, so a
// device can still be advertised for several readbacks after an accepted
// remove-device. The poll must not report the absence as unproven merely
// because early readbacks still saw the device.
func TestJuiceFSRemoveStaleCHDevicePollsAcrossAsyncHotUnplug(t *testing.T) {
	oldInfo, oldRemove := juicefsCHInfo, juicefsCHRemoveDevice
	oldInterval, oldDeadline := juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline
	t.Cleanup(func() {
		juicefsCHInfo, juicefsCHRemoveDevice = oldInfo, oldRemove
		juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = oldInterval, oldDeadline
	})
	juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = time.Millisecond, time.Second
	tag := sharedVolumeTag("att_async")
	juicefsCHRemoveDevice = func(string, string) ([]byte, error) { return nil, nil }
	// Present for the pre-check plus 3 post-removal polls, then absent.
	const staleReadbacks = 3
	infoCalls := 0
	juicefsCHInfo = func(string) ([]byte, error) {
		infoCalls++
		if infoCalls <= 1+staleReadbacks {
			return juicefsCHInfoPresentJSON(tag), nil
		}
		return juicefsCHInfoPresentJSON(), nil
	}
	if err := juicefsRemoveStaleCHDevice("api", "att_async"); err != nil {
		t.Fatalf("device absence poll did not converge across an asynchronous hot-unplug: %v", err)
	}
	if infoCalls < 1+staleReadbacks+1 {
		t.Fatalf("poll did not retry enough to observe eventual absence: calls=%d", infoCalls)
	}
}

// TestJuiceFSRemoveStaleCHDeviceUnprovenAfterDeadline proves the poll still
// fails closed: a device that never leaves the running config within the
// bounded deadline must still be reported as unproven, not silently accepted.
func TestJuiceFSRemoveStaleCHDeviceUnprovenAfterDeadline(t *testing.T) {
	oldInfo, oldRemove := juicefsCHInfo, juicefsCHRemoveDevice
	oldInterval, oldDeadline := juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline
	t.Cleanup(func() {
		juicefsCHInfo, juicefsCHRemoveDevice = oldInfo, oldRemove
		juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = oldInterval, oldDeadline
	})
	juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = time.Millisecond, 20*time.Millisecond
	tag := sharedVolumeTag("att_stuck")
	juicefsCHRemoveDevice = func(string, string) ([]byte, error) { return nil, nil }
	juicefsCHInfo = func(string) ([]byte, error) { return juicefsCHInfoPresentJSON(tag), nil }
	if err := juicefsRemoveStaleCHDevice("api", "att_stuck"); err == nil {
		t.Fatal("a device that never leaves the running config was accepted as absent")
	}
}

// TestJuiceFSRemoveStaleCHDeviceToleratesAlreadyAbsentReply mirrors
// chRemoveSharedFS: a remove-device call that fails because the device is
// already gone (a retry racing an earlier accepted removal, or a
// guest-triggered eject) must not fence recovery.
func TestJuiceFSRemoveStaleCHDeviceToleratesAlreadyAbsentReply(t *testing.T) {
	oldInfo, oldRemove := juicefsCHInfo, juicefsCHRemoveDevice
	oldInterval, oldDeadline := juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline
	t.Cleanup(func() {
		juicefsCHInfo, juicefsCHRemoveDevice = oldInfo, oldRemove
		juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = oldInterval, oldDeadline
	})
	juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = time.Millisecond, 200*time.Millisecond
	tag := sharedVolumeTag("att_gone")
	first := true
	juicefsCHInfo = func(string) ([]byte, error) {
		if first {
			first = false
			return juicefsCHInfoPresentJSON(tag), nil
		}
		return juicefsCHInfoPresentJSON(), nil
	}
	juicefsCHRemoveDevice = func(string, string) ([]byte, error) {
		return []byte("error: no such device"), errors.New("remove-device failed")
	}
	if err := juicefsRemoveStaleCHDevice("api", "att_gone"); err != nil {
		t.Fatalf("an already-absent-device reply from remove-device was not tolerated: %v", err)
	}
}

// withJuiceFSAbsentSandboxProcs fixes the hypervisor process table a test is
// reasoning about: the sandbox under test is gone, and nothing else is running.
//
// An absence proof otherwise answers from every process on the machine and
// fails closed on any cmdline it cannot read, so a container init or another
// package's test child -- neither of which the test knows about -- refuses the
// detach. Tests that want the real scan call scanCHProcsWith directly.
func withJuiceFSAbsentSandboxProcs(t *testing.T) {
	t.Helper()
	old := juicefsDetachProcScan
	t.Cleanup(func() { juicefsDetachProcScan = old })
	juicefsDetachProcScan = func() (map[string]int, bool) { return map[string]int{}, true }
}

func juicefsResumeDetachTestMeta(attachmentID string) juicefsAttachmentMeta {
	return juicefsAttachmentMeta{
		AttachmentID: attachmentID, VolumeID: "vol_resume", OrganizationID: "org_resume",
		SandboxID: "sbx_resume", MountPath: "/data", Subpath: "workspaces/resume", Mode: "rw",
		NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "3", AttachEpoch: 2,
		OperationID: "op_resume_detach",
	}
}

func juicefsResumeDetachTestRequest(meta juicefsAttachmentMeta) juicefsDetachRequest {
	return juicefsDetachRequest{juicefsVolumeRequest: juicefsVolumeRequest{
		VolumeID: meta.VolumeID, OrganizationID: meta.OrganizationID, NamespaceFingerprint: meta.NamespaceFingerprint,
		OperationID: meta.OperationID, VolumeGeneration: meta.VolumeGeneration,
	}, AttachmentID: meta.AttachmentID, SandboxID: meta.SandboxID, MountPath: meta.MountPath, AttachEpoch: meta.AttachEpoch}
}

// TestJuiceFSResumeInterruptedDetachIsNoOpWithoutDurableEvidence proves the
// resume path (juicefsResumeInterruptedDetach, the started-receipt detach
// reconstructor added for the async-hot-unplug fix) never touches a live or
// active attachment: it only re-runs the risky tail when both an in-memory
// mount AND a durable replay_required record agree on the exact identity.
func TestJuiceFSResumeInterruptedDetachIsNoOpWithoutDurableEvidence(t *testing.T) {
	oldRoot := juicefsAttachmentRoot
	juicefsAttachmentRoot = t.TempDir()
	t.Cleanup(func() { juicefsAttachmentRoot = oldRoot })

	// Missing local identity still requires negative transport proof before
	// the shared writer marker can be retracted.
	meta := juicefsResumeDetachTestMeta("att_resume_missing")
	p := juicefsResumeDetachTestRequest(meta)
	if err := juicefsResumeInterruptedDetach(p); err == nil {
		t.Fatal("resume without a running guest silently skipped final transport and marker proof")
	}

	// In-memory entry present but its identity conflicts with the request.
	metaConflict := juicefsResumeDetachTestMeta("att_resume_conflict")
	mConflict := &juicefsVolumeMount{meta: metaConflict, export: filepath.Join(t.TempDir(), "export"), done: make(chan struct{})}
	juicefsVolumes.Store(metaConflict.AttachmentID, mConflict)
	t.Cleanup(func() { juicefsVolumes.Delete(metaConflict.AttachmentID) })
	pConflict := juicefsResumeDetachTestRequest(metaConflict)
	pConflict.MountPath = "/somewhere/else"
	if err := juicefsResumeInterruptedDetach(pConflict); err == nil {
		t.Fatal("resume accepted a request whose identity conflicts with the active attachment")
	}
	if _, ok := juicefsVolumes.Load(metaConflict.AttachmentID); !ok {
		t.Fatal("an identity-conflicting resume must never remove the active attachment")
	}

	// In-memory entry matches, but durable evidence says "active", not
	// replay_required: the risky tail must never run against a live mount.
	metaActive := juicefsResumeDetachTestMeta("att_resume_active")
	mActive := &juicefsVolumeMount{meta: metaActive, export: filepath.Join(t.TempDir(), "export"), done: make(chan struct{})}
	juicefsVolumes.Store(metaActive.AttachmentID, mActive)
	t.Cleanup(func() { juicefsVolumes.Delete(metaActive.AttachmentID) })
	if err := writeJuiceFSAttachmentState(mActive, "active", ""); err != nil {
		t.Fatal(err)
	}
	pActive := juicefsResumeDetachTestRequest(metaActive)
	if err := juicefsResumeInterruptedDetach(pActive); err != nil {
		t.Fatalf("resume must not fail on a non-replay_required record, only skip it: %v", err)
	}
	if _, ok := juicefsVolumes.Load(metaActive.AttachmentID); !ok {
		t.Fatal("resume touched a live/active attachment despite no replay_required evidence")
	}
}

// Even after physical transport absence is proven, the attachment remains
// recoverable until its shared marker can be retracted in the exact namespace.
// Stub only these external observations so this also exercises the physical-
// absence branch on Linux runners without a working systemd instance.
func TestJuiceFSResumeInterruptedDetachPreservesRecoveryUntilFenceRetraction(t *testing.T) {
	withJuiceFSAbsentSandboxProcs(t)
	oldRoot := juicefsAttachmentRoot
	juicefsAttachmentRoot = t.TempDir()
	t.Cleanup(func() { juicefsAttachmentRoot = oldRoot })
	oldAbsent, oldMarker := juicefsDetachTransportAbsent, juicefsDetachRemoveMarker
	t.Cleanup(func() { juicefsDetachTransportAbsent, juicefsDetachRemoveMarker = oldAbsent, oldMarker })
	juicefsDetachTransportAbsent = func(juicefsDetachRequest) error { return nil }
	markerErr := errors.New("namespace cannot be verified")
	juicefsDetachRemoveMarker = func(juicefsDetachRequest) error { return markerErr }

	meta := juicefsResumeDetachTestMeta("att_resume_no_sandbox")
	m := &juicefsVolumeMount{meta: meta, export: filepath.Join(t.TempDir(), "export"), done: make(chan struct{})}
	juicefsVolumes.Store(meta.AttachmentID, m)
	t.Cleanup(func() { juicefsVolumes.Delete(meta.AttachmentID) })
	if err := writeJuiceFSAttachmentState(m, "replay_required", "transport recovery failed; replay required"); err != nil {
		t.Fatal(err)
	}
	vmsMu.Lock()
	delete(vms, meta.SandboxID)
	vmsMu.Unlock()
	p := juicefsResumeDetachTestRequest(meta)
	if err := juicefsResumeInterruptedDetach(p); !errors.Is(err, markerErr) {
		t.Fatalf("resume did not reach the final shared fence: %v", err)
	}
	if _, ok := juicefsVolumes.Load(meta.AttachmentID); !ok {
		t.Fatal("a fenced resume must preserve the attachment for a later retry")
	}
	if state, err := readJuiceFSAttachmentState(meta.AttachmentID); err != nil || !juicefsDetachStateMatchesRequest(state, p) {
		t.Fatalf("a fenced resume lost its durable retry identity: %v", err)
	}
	juicefsDetachRemoveMarker = func(juicefsDetachRequest) error { return nil }
	if err := juicefsResumeInterruptedDetach(p); err != nil {
		t.Fatalf("same-identity retry failed after fence retraction became available: %v", err)
	}
	if _, ok := juicefsVolumes.Load(meta.AttachmentID); ok {
		t.Fatal("completed detach retained a stale in-memory recovery entry")
	}
}

// TestJuiceFSResumeInterruptedDetachRunsTheSameIdempotentTail is a structural
// guard on the fix: the started-receipt reconstructor must call the resume
// path before proving absence, and the resume path must call exactly the
// same idempotent primitives detachJuiceFSVolume itself calls on a first
// attempt -- so a replay under the same operation id can only converge to
// the outcome a fresh detach would have produced.
func TestJuiceFSResumeInterruptedDetachRunsTheSameIdempotentTail(t *testing.T) {
	src := srcOf(t, "juicefs_volumes.go")
	reconstruct := funcBody(t, src, "func juicefsReconstructStartedOperation(")
	resumeIdx := strings.Index(reconstruct, "juicefsResumeInterruptedDetach(p)")
	absentIdx := strings.Index(reconstruct, "juicefsProveAttachmentAbsent(p)")
	if resumeIdx < 0 || absentIdx < 0 || resumeIdx > absentIdx {
		t.Fatal("started-receipt reconstruction does not resume an interrupted detach before proving absence")
	}
	resume := funcBody(t, src, "func juicefsResumeInterruptedDetach(")
	for _, required := range []string{
		`state.RecoveryState != "replay_required"`,
		"juicefsDetachStateMatchesRequest(state, p)",
		"juicefsRemoveStaleCHDevice(api, p.AttachmentID)",
		"juicefsStopVirtiofsd(m)",
		"juicefsRemoveAttachmentBase(filepath.Dir(m.export), m.export)",
		"juicefsFinalizeDetachedAttachment(p)",
	} {
		if !strings.Contains(resume, required) {
			t.Fatalf("interrupted-detach resume lacks required step %q", required)
		}
	}
	detach := funcBody(t, src, "func detachJuiceFSVolume(")
	for _, step := range []string{"juicefsRemoveStaleCHDevice(", "juicefsStopVirtiofsd(", "juicefsRemoveAttachmentBase(", "juicefsFinalizeDetachedAttachment("} {
		if !strings.Contains(detach, step) {
			t.Fatalf("first-attempt detach no longer calls %q; resume path would diverge from it", step)
		}
	}
	finalize := funcBody(t, src, "func juicefsFinalizeDetachedAttachment(")
	if strings.Contains(resume, "juicefsVolumes.Delete(") || strings.Contains(detach, "juicefsVolumes.Delete(") ||
		strings.Index(finalize, "juicefsVolumes.Delete(") < strings.Index(finalize, "juicefsDetachRemoveMarker(p)") {
		t.Fatal("detach discards its in-memory recovery identity before shared-fence retraction")
	}
}

func TestJuiceFSHeartbeatMetricsAreVersionedAndBounded(t *testing.T) {
	if juicefsMetricCounter(juicefsMetricsMaxCounter+1) != int64(juicefsMetricsMaxCounter) {
		t.Fatal("heartbeat counter is not JSON-safe bounded")
	}
	m := juicefsHeartbeatMetricSnapshot()
	if m.Version != juicefsMetricsWireVersion || m.ActiveAttachments < 0 || m.ActiveAttachments > juicefsMetricsMaxAttachment {
		t.Fatalf("invalid bounded heartbeat metrics: %#v", m)
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"\"metadataOps\"", "\"metadataLatencyMicros\"", "\"objectStoreErrors\"", "\"quotaReconciliations\"", "\"quotaDrift\"", "\"mountHealthy\""} {
		if !strings.Contains(string(b), key) {
			t.Fatalf("missing aggregate telemetry field %s", key)
		}
	}
}

func TestJuiceFSRootMountGenerationAndPositiveMetadataProbeFenceCapability(t *testing.T) {
	src := srcOf(t, "juicefs_volumes.go")
	for _, required := range []string{
		"juicefsMountGenerationProbe", "juicefsRootMountGeneration", "juicefsMountSupervisorLoop",
		"juicefsQuiesceForRootMountRecovery", "juicefsSyncFS(m.export)",
		"juicefsSystemctl(ctx, \"restart\", \"platinum-juicefs-mount.service\")",
		"attachJuiceFSVolumeWithRootRecovery", "juicefsMetadataProbe", "juicefsMetadataHealthy",
		"juicefsRuntimeHealthyUnfenced",
	} {
		if !strings.Contains(src, required) {
			t.Fatalf("missing root mount generation/health fence %q", required)
		}
	}
	juicefsRootMountState.Lock()
	oldGeneration, oldRecovering, oldFenced, oldUnhealthy := juicefsRootMountState.generation, juicefsRootMountState.recovering, juicefsRootMountState.fenced, juicefsRootMountState.unhealthySuccessive
	juicefsRootMountState.generation, juicefsRootMountState.recovering, juicefsRootMountState.fenced, juicefsRootMountState.unhealthySuccessive = "", false, true, 0
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.generation, juicefsRootMountState.recovering, juicefsRootMountState.fenced, juicefsRootMountState.unhealthySuccessive = oldGeneration, oldRecovering, oldFenced, oldUnhealthy
		juicefsRootMountState.Unlock()
	})
	if !juicefsRootMountFenced() {
		t.Fatal("fenced root client did not retract runtime health")
	}
}

func TestJuiceFSDetachAndDeleteRequireHostFlushAndExactCleanupProof(t *testing.T) {
	src := srcOf(t, "juicefs_volumes.go") + srcOf(t, "juicefs_delete_recovery.go")
	for _, required := range []string{
		"juicefsSyncFS(m.export)",
		"juicefsMarkRecovery(m, \"flush_uncertain\"",
		"deactivateJuiceFSVolumesForSandboxAfterGuestDeath",
		"after host export flush uncertainty",
		"readJuiceFSAttachmentState(strings.TrimSuffix(entry.Name(), \".json\"))",
		"juicefsCanonicalVolumeAbsent(c, p.OrganizationID, p.VolumeID)",
		"JuiceFS quota remains after volume directory deletion",
	} {
		if !strings.Contains(src, required) {
			t.Fatalf("missing fail-closed flush/delete invariant %q", required)
		}
	}
	umount, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "infra", "scripts", "juicefs-umount.sh"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(umount), "umount --flush") {
		t.Fatal("supervised JuiceFS unmount does not flush staged writes")
	}
}

func TestJuiceFSGitUsesHostOnlyGitDirWithoutStoredRemoteOrCredentialHooks(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is unavailable in this test environment")
	}
	dir, gitDir := filepath.Join(t.TempDir(), "worktree"), filepath.Join(t.TempDir(), "workspace.git")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10_000_000_000)
	defer cancel()
	init := exec.CommandContext(ctx, "git", "init", "--bare", "--initial-branch=workspace_safe", gitDir)
	init.Env = juicefsGitEnvironment(nil)
	if err := init.Run(); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "config", "core.bare", "false"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); !os.IsNotExist(err) {
		t.Fatalf("guest worktree exposes .git metadata: %v", err)
	}
	if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "config", "--get-regexp", "^remote\\."); err == nil {
		t.Fatal("workspace persisted a remote that could expose a host path")
	}
	if err := os.WriteFile(filepath.Join(dir, "safe.txt"), []byte("safe\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(t.TempDir(), "hook-ran")
	hook := "#!/bin/sh\n[ -z \"${PT_JUICEFS_S3_SECRET_KEY:-}\" ] || touch '" + marker + "'\nexit 0\n"
	if err := os.WriteFile(filepath.Join(gitDir, "hooks", "pre-commit"), []byte(hook), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PT_JUICEFS_S3_SECRET_KEY", "must-not-reach-git")
	if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "-c", "user.name=platinum:test", "-c", "user.email=test@platinum.invalid", "commit", "-m", "safe"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("Git hook received a host credential environment")
	}
	// Ephemeral GIT_CONFIG remote plumbing is expected, but a persisted remote
	// would leak its host-only bare path through a guest-readable worktree.
	if strings.Contains(srcOf(t, "juicefs_git.go"), `"remote", "add"`) {
		t.Fatal("Git workspace code persists a host remote")
	}
}

func TestJuiceFSGitCanonicalBareStartsAtMainAndWorkspaceBranchCannotBeMain(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is unavailable in this test environment")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c := juicefsConfig{MountRoot: t.TempDir()}
	bare, err := juicefsGitEnsureBare(ctx, c, "project_safe", "org_safe")
	if err != nil {
		t.Fatal(err)
	}
	verify := exec.CommandContext(ctx, "git", "--git-dir="+bare, "rev-parse", "--verify", "refs/heads/main")
	verify.Env = juicefsGitEnvironment(nil)
	if err := verify.Run(); err != nil {
		t.Fatalf("canonical project baseline is missing: %v", err)
	}
	if _, err := juicefsGitEnsureBare(ctx, c, "project_safe", "org_safe"); err != nil {
		t.Fatalf("idempotent canonical bare replay failed: %v", err)
	}
	bad := juicefsGitRequest{WorkspaceID: "workspace_safe", ProjectID: "project_safe", OrganizationID: "org_safe", VolumeID: "vol_safe", SandboxID: "sbx_safe", Branch: "main", ActorID: "usr_safe", OperationID: "op_safe"}
	if err := juicefsGitValidateRequest(bad); err == nil {
		t.Fatal("workspace request was allowed to write the canonical main branch")
	}
}

func TestJuiceFSGitCanonicalBareBindsOrganizationBeforeGitInitialization(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is unavailable in this test environment")
	}
	c := juicefsConfig{MountRoot: t.TempDir()}
	interrupted, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := juicefsGitEnsureBare(interrupted, c, "project_marker", "org_marker")
	if !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("interrupted first Git initialization was not fenced for replay: %v", err)
	}
	bare, err := juicefsGitBareRepo(c, "project_marker")
	if err != nil {
		t.Fatal(err)
	}
	marker, err := os.ReadFile(juicefsGitProjectMarkerPath(bare))
	if err != nil || strings.TrimSpace(string(marker)) != "org_marker" {
		t.Fatalf("canonical project marker was not durably bound before init: marker=%q err=%v", marker, err)
	}
	ctx, stop := context.WithTimeout(context.Background(), 10*time.Second)
	defer stop()
	if _, err := juicefsGitEnsureBare(ctx, c, "project_marker", "org_marker"); err != nil {
		t.Fatalf("same-org replay after interrupted init did not converge: %v", err)
	}
	if _, err := juicefsGitEnsureBare(ctx, c, "project_marker", "org_other"); err == nil {
		t.Fatal("different organization adopted a pre-bound canonical project")
	}
	verify := exec.CommandContext(ctx, "git", "--git-dir="+bare, "rev-parse", "--verify", "refs/heads/main")
	verify.Env = juicefsGitEnvironment(nil)
	if err := verify.Run(); err != nil {
		t.Fatalf("same-org replay did not complete the default branch: %v", err)
	}
}

func TestJuiceFSGitReadOpenNeverCreatesOrSeedsCanonicalProject(t *testing.T) {
	c := juicefsConfig{MountRoot: t.TempDir()}
	if _, err := juicefsGitOpenBare(context.Background(), c, "project_read", "org_read"); err == nil {
		t.Fatal("read-only canonical open accepted an absent project")
	}
	if _, err := os.Lstat(filepath.Join(c.MountRoot, "system")); !os.IsNotExist(err) {
		t.Fatalf("read-only canonical open created hidden namespace: %v", err)
	}
	src := srcOf(t, "juicefs_git.go")
	for declaration, forbidden := range map[string][]string{
		"func withJuiceFSGitWorkspace(": {"juicefsGitPrepareProject(", "juicefsGitEnsureBare(", "juicefsGitWorkspaceDir("},
		"func juicefsGitProjectRead(":   {"juicefsGitPrepareProject(", "juicefsGitEnsureBare("},
		"func juicefsGitOpenBare(":      {"juicefsGitBareRepo(", "juicefsGitSeedDefaultBranch("},
	} {
		body := funcBody(t, src, declaration)
		for _, disallowed := range forbidden {
			if strings.Contains(body, disallowed) {
				t.Fatalf("read-only Git path %s still mutates through %s", declaration, disallowed)
			}
		}
	}
}

func TestJuiceFSGitCanonicalProjectQuotaIsExplicitAndReadBack(t *testing.T) {
	src := srcOf(t, "juicefs_git.go")
	for _, required := range []string{
		"ProjectQuotaBytes, ProjectInodeQuota", "juicefsGitEnsureProjectQuota",
		"juicefsGitPrepareProject", "Git project root cannot be prepared",
		"quota", "set", "Git project JuiceFS quota readback does not match reserved limits",
		"juicefsQuotaObservationForPath", "projectLogicalBytes", "projectLogicalInodes",
		"ProjectQuotaBytes>>30", "juicefsGitVerifyProjectQuota",
	} {
		if !strings.Contains(src, required) {
			t.Fatalf("missing bounded Git project quota invariant %q", required)
		}
	}
	for _, bad := range []juicefsGitRequest{{ProjectQuotaBytes: 0, ProjectInodeQuota: 1}, {ProjectQuotaBytes: 1, ProjectInodeQuota: 0}, {ProjectQuotaBytes: 8193 * (1 << 30), ProjectInodeQuota: 1}, {ProjectQuotaBytes: 1, ProjectInodeQuota: 100_000_001}} {
		if err := juicefsGitValidateProjectQuota(bad); err == nil {
			t.Fatalf("accepted unbounded/unsafe Git project quota: %#v", bad)
		}
	}
	if err := juicefsGitValidateProjectQuota(juicefsGitRequest{ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 1000}); err != nil {
		t.Fatalf("rejected bounded Git project quota: %v", err)
	}
	c := juicefsConfig{MountRoot: t.TempDir()}
	dir, err := juicefsGitWorkspaceDir(c, "project_safe", "workspace_safe")
	if err != nil || !strings.Contains(dir, "/system/git/project_safe.git/workspaces/workspace_safe.git") || strings.Contains(dir, "/system/git/workspaces/") {
		t.Fatalf("workspace Git metadata escaped project quota root: dir=%q err=%v", dir, err)
	}
}

func TestJuiceFSGitProjectUsageAndPurgeAreReceiptBoundedAndSkipTrash(t *testing.T) {
	volumes := srcOf(t, "juicefs_volumes.go")
	git := srcOf(t, "juicefs_git.go")
	main := srcOf(t, "main.go")
	for _, required := range []string{
		`case "volume.juicefs_git_project_usage"`,
		`return "git_project_usage"`,
		`juicefsGitProjectUsage(p)`,
		`juicefsGitVerifyProjectQuota`,
		`case "volume.juicefs_git_project_delete"`,
		`return "git_project_delete"`,
		`juicefsGitProjectDelete(p)`,
		`"quotaReleased": true`,
	} {
		if !strings.Contains(main+volumes+git, required) {
			t.Fatalf("missing Git project usage contract %q", required)
		}
	}
	for _, required := range []string{
		"juicefsRmrSkipTrashRelative(c, []string{\"orgs\"",
		"juicefsRmrSkipTrashRelative(c, []string{\"system\"",
		"juicefsGitProjectEvidence(c, p)",
		"func juicefsGitProjectDeletePreflight",
		"canonical Git project still has hidden workspace metadata",
		"juicefsSyncFS(filepath.Join(c.MountRoot, \"system\", \"git\", p.ProjectID+\".git\"))",
		"juicefsQuotaPathRemoved(c, internalPath)",
	} {
		if !strings.Contains(srcOf(t, "juicefs_confinement_linux.go")+git, required) {
			t.Fatalf("missing confined skip-trash purge proof %q", required)
		}
	}
}

func TestJuiceFSGitProjectDeleteReceiptFencesQuotaAndNamespace(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	oldManifestRoot := juicefsGitWriterManifestRoot
	juicefsOperationStateRoot = t.TempDir()
	juicefsGitWriterManifestRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot, juicefsGitWriterManifestRoot = oldRoot, oldManifestRoot })
	base := `{"operationId":"op_git_project_delete","projectId":"project_safe","organizationId":"org_safe","projectQuotaBytes":1073741824,"projectInodeQuota":100000,"namespaceFingerprint":"` + strings.Repeat("a", 64) + `"}`
	if err := juicefsPersistOperationIntent("volume.juicefs_git_project_delete", json.RawMessage(base)); err != nil {
		t.Fatal(err)
	}
	result := map[string]any{"projectId": "project_safe", "deleted": true, "quotaReleased": true}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_git_project_delete", json.RawMessage(base), result); err != nil {
		t.Fatal(err)
	}
	if got, replayed := juicefsReceiptReplay("volume.juicefs_git_project_delete", json.RawMessage(base)); !replayed || got["projectId"] != "project_safe" || got["quotaReleased"] != true {
		t.Fatalf("same project delete did not replay its exact safe receipt: got=%#v replayed=%v", got, replayed)
	}
	for _, changed := range []string{
		strings.Replace(base, `"organizationId":"org_safe"`, `"organizationId":"org_other"`, 1),
		strings.Replace(base, `"projectQuotaBytes":1073741824`, `"projectQuotaBytes":2147483648`, 1),
		strings.Replace(base, strings.Repeat("a", 64), strings.Repeat("b", 64), 1),
	} {
		if _, replayed := juicefsReceiptReplay("volume.juicefs_git_project_delete", json.RawMessage(changed)); replayed {
			t.Fatalf("project delete replay accepted changed immutable identity: %s", changed)
		}
	}
	valid := juicefsGitRequest{ProjectID: "project_safe", OrganizationID: "org_safe", OperationID: "op_git_project_delete", ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 1000}
	if err := juicefsGitValidateProjectDeleteRequest(valid); err != nil {
		t.Fatalf("minimal project-delete request was rejected: %v", err)
	}
	for _, bad := range []juicefsGitRequest{
		{ProjectID: "../escape", OrganizationID: "org_safe", OperationID: "op_git_project_delete", ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 1000},
		{ProjectID: "project_safe", OrganizationID: "org_safe", OperationID: "op_git_project_delete", ProjectQuotaBytes: 0, ProjectInodeQuota: 1000},
		{ProjectID: "project_safe", OrganizationID: "org_safe", OperationID: "op_git_project_delete", ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 0},
	} {
		if err := juicefsGitValidateProjectDeleteRequest(bad); err == nil {
			t.Fatalf("unsafe project-delete request was accepted: %#v", bad)
		}
	}
}

func TestJuiceFSGitPostPushReplayFindsCanonicalOperationCommit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is unavailable in this test environment")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	bare, work := filepath.Join(t.TempDir(), "canonical.git"), filepath.Join(t.TempDir(), "writer")
	for _, args := range [][]string{{"init", "--bare", "--initial-branch=main", bare}, {"init", "--initial-branch=branch_safe", work}} {
		cmd := exec.CommandContext(ctx, "git", args...)
		cmd.Env = juicefsGitEnvironment(nil)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v (%s)", args, err, out)
		}
	}
	if err := os.WriteFile(filepath.Join(work, "file.txt"), []byte("checkpoint\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsGitHostRun(ctx, work, nil, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	token, err := juicefsGitOperationToken("checkpoints", "checkpoint_safe", "op_safe")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsGitHostRun(ctx, work, nil, "-c", "user.name=platinum:test", "-c", "user.email=test@platinum.invalid", "-c", "commit.gpgSign=false", "commit", "--no-gpg-sign", "-m", "checkpoint", "-m", token); err != nil {
		t.Fatal(err)
	}
	pushEnv := []string{"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=remote.platinum.url", "GIT_CONFIG_VALUE_0=" + bare, "GIT_CONFIG_KEY_1=protocol.file.allow", "GIT_CONFIG_VALUE_1=always"}
	if _, err := juicefsGitHostRun(ctx, work, pushEnv, "push", "platinum", "HEAD:refs/heads/branch_safe"); err != nil {
		t.Fatal(err)
	}
	// A branch commit with a tenant-controllable message is never operation
	// evidence. The real checkpoint/merge path pushes this exact hidden ref in
	// the same atomic transaction as the branch update; an old branch-only
	// push must not be attributed to a later known operation ID.
	commit, tree, found, err := juicefsGitFindOperationCommit(ctx, bare, "checkpoints", "checkpoint_safe", "op_safe", "")
	if err != nil || found || commit != "" || tree != "" {
		t.Fatalf("branch-only push was incorrectly treated as operation evidence: commit=%q tree=%q found=%v err=%v", commit, tree, found, err)
	}
	if _, _, outcome, err := juicefsGitClassifyAtomicPushFailure(ctx, bare, "checkpoints", "checkpoint_safe", "op_safe", "refs/heads/branch_safe", strings.Repeat("0", 40), "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"); err != nil || outcome != juicefsGitAtomicPushConflicted {
		t.Fatalf("failed force-with-lease push was not classified as a canonical conflict: outcome=%q err=%v", outcome, err)
	}
	opRef, err := juicefsGitOperationRef("checkpoints", "checkpoint_safe", "op_safe")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsGitHostRun(ctx, work, pushEnv, "push", "--atomic", "platinum", "HEAD:refs/heads/branch_safe", "HEAD:"+opRef); err != nil {
		t.Fatal(err)
	}
	commitOut, err := juicefsGitHostRun(ctx, bare, nil, "rev-parse", "refs/heads/branch_safe")
	if err != nil {
		t.Fatal(err)
	}
	commit = strings.TrimSpace(string(commitOut))
	if recovered, _, found, err := juicefsGitFindOperationCommit(ctx, bare, "checkpoints", "checkpoint_safe", "op_safe", ""); err != nil || !found || recovered != commit {
		t.Fatalf("durable operation ref replay mismatch: recovered=%q found=%v err=%v", recovered, found, err)
	}
	if recovered, tree, outcome, err := juicefsGitClassifyAtomicPushFailure(ctx, bare, "checkpoints", "checkpoint_safe", "op_safe", "refs/heads/branch_safe", "", commit); err != nil || outcome != juicefsGitAtomicPushSucceeded || recovered != commit || tree == "" {
		t.Fatalf("post-push operation/target readback did not recover exact success: commit=%q tree=%q outcome=%q err=%v", recovered, tree, outcome, err)
	}
}

// An attachment ID is never reused after its detach, so a guard map that is
// only ever written grows for the life of the agent. Reaping has to stay safe
// under contention: two callers must never serialize on two different mutexes
// for the same attachment.
func TestJuiceFSAttachmentGuardsAreReapedAndStillSerialize(t *testing.T) {
	const id = "att_guard_reap"
	present := func() bool {
		juicefsAttachmentLocksMu.Lock()
		defer juicefsAttachmentLocksMu.Unlock()
		_, ok := juicefsAttachmentLocks[id]
		return ok
	}
	unlock := juicefsAttachmentLock(id)
	if !present() {
		t.Fatal("an acquired attachment guard was not registered")
	}
	unlock()
	if present() {
		t.Fatal("a fully released attachment guard leaked into the guard map")
	}

	// A second caller arriving while the first still holds the guard must get
	// the same one, and the entry must survive until both have left.
	first := juicefsAttachmentLock(id)
	entered := make(chan struct{})
	acquired := make(chan func(), 1)
	go func() {
		close(entered)
		acquired <- juicefsAttachmentLock(id)
	}()
	<-entered
	select {
	case <-acquired:
		t.Fatal("a second caller acquired the same attachment guard while it was held")
	case <-time.After(100 * time.Millisecond):
	}
	first()
	second := <-acquired
	if !present() {
		t.Fatal("the attachment guard was reaped while a caller still held it")
	}
	second()
	if present() {
		t.Fatal("the attachment guard survived its last release")
	}
}

// juicefsRunGuestScript executes a generated guest script the way the guest
// would, against a fake mount table and with mount/umount/sync stubbed so the
// real classification and control flow are exercised rather than asserted on
// by substring. It returns stdout, the stubbed calls, and the exit code.
func juicefsRunGuestScript(t *testing.T, script, procMounts string) (string, []string, int) {
	t.Helper()
	if _, err := exec.LookPath("awk"); err != nil {
		t.Skip("awk is unavailable")
	}
	dir := t.TempDir()
	mounts := filepath.Join(dir, "mounts")
	if err := os.WriteFile(mounts, []byte(procMounts), 0o600); err != nil {
		t.Fatal(err)
	}
	calls := filepath.Join(dir, "calls")
	bin := filepath.Join(dir, "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	// `ls` is recorded, not satisfied: the publication script's bounded getattr
	// is part of what it means to publish a mount (mount(2) returns 0 on a
	// virtio-fs tag whose device is gone, so the probe is the only thing that
	// distinguishes a published mount from a hung one) and the assertions below
	// check it actually runs.
	for _, name := range []string{"mount", "umount", "sync", "ls"} {
		stub := "#!/bin/sh\nprintf '%s %s\\n' " + name + " \"$*\" >> " + calls + "\nexit 0\n"
		if err := os.WriteFile(filepath.Join(bin, name), []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// The guest runs as root against a real mount path; the test does not, so
	// the directory creation is satisfied rather than recorded.
	if err := os.WriteFile(filepath.Join(bin, "mkdir"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", "-c", strings.ReplaceAll(script, "/proc/mounts", mounts))
	cmd.Env = []string{"PATH=" + bin + ":/usr/bin:/bin"}
	out, err := cmd.Output()
	code := 0
	if err != nil {
		exitErr, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatal(err)
		}
		code = exitErr.ExitCode()
	}
	recorded, readErr := os.ReadFile(calls)
	if readErr != nil && !os.IsNotExist(readErr) {
		t.Fatal(readErr)
	}
	return string(out), strings.Split(strings.TrimSpace(string(recorded)), "\n"), code
}

// A held JuiceFS path must never fall back to the sandbox's own root disk: an
// unmount there has to leave an unwritable barrier behind, and a later attach
// has to take exactly that barrier down before it mounts virtio-fs.
func TestJuiceFSGuestUnmountLeavesAnUnwritableBarrierAndAttachRemovesIt(t *testing.T) {
	const path = "/mnt/shared"
	live := "ptsv-abcd " + path + " virtiofs rw,relatime 0 0\n/dev/vda / ext4 rw 0 0\n"
	held := juicefsHeldPlaceholderSource + " " + path + " tmpfs ro,nosuid,nodev,noexec,size=4k 0 0\n/dev/vda / ext4 rw 0 0\n"
	bare := "/dev/vda / ext4 rw 0 0\n"

	// 1. A live virtio-fs mount is unmounted and immediately covered by the
	//    read-only placeholder, in that order and in the same guest command.
	var scripts []string
	execFn := func(sandboxID string, cmd []string, timeout time.Duration) (any, error) {
		if sandboxID != "sbx_held" || len(cmd) != 3 || cmd[0] != "sh" || cmd[1] != "-c" || timeout != 15*time.Second {
			t.Fatalf("unexpected guest exec: sandbox=%q cmd=%v timeout=%s", sandboxID, cmd, timeout)
		}
		scripts = append(scripts, cmd[2])
		stdout, _, code := juicefsRunGuestScript(t, cmd[2], live)
		return map[string]any{"exit_code": code, "stdout": stdout}, nil
	}
	unmounted, err := juicefsUnmountGuestIfMountedWith(execFn, "sbx_held", path)
	if err != nil || !unmounted {
		t.Fatalf("guest unmount was not confirmed: unmounted=%v err=%v", unmounted, err)
	}
	if len(scripts) != 1 {
		t.Fatalf("expected exactly one guest command, got %d", len(scripts))
	}
	_, calls, code := juicefsRunGuestScript(t, scripts[0], live)
	if code != 0 || len(calls) != 3 {
		t.Fatalf("unmount script did not run cleanly: exit=%d calls=%v", code, calls)
	}
	if calls[0] != "sync " || calls[1] != "umount "+path {
		t.Fatalf("the guest mount was not flushed and unmounted first: %v", calls)
	}
	for _, required := range []string{"-t tmpfs", "ro,", "nosuid", "nodev", "noexec", "mode=0555", juicefsHeldPlaceholderSource, path} {
		if !strings.Contains(calls[2], required) {
			t.Fatalf("the barrier left over the unmounted path is not an unwritable placeholder (%q missing): %v", required, calls[2])
		}
	}

	// 2. The placeholder is the proof the guest mount is gone, so a second
	//    unmount is a no-op and the detach absence proof can still complete.
	stdout, calls, code := juicefsRunGuestScript(t, scripts[0], held)
	if code != 0 || stdout != "absent" || len(calls) != 1 || calls[0] != "" {
		t.Fatalf("replaying the unmount over its own barrier was not a no-op: exit=%d stdout=%q calls=%v", code, stdout, calls)
	}
	presentExec := func(mountTable string) func(string, []string, time.Duration) (any, error) {
		return func(_ string, cmd []string, _ time.Duration) (any, error) {
			out, _, exit := juicefsRunGuestScript(t, cmd[2], mountTable)
			return map[string]any{"exit_code": exit, "stdout": out}, nil
		}
	}
	for table, want := range map[string]bool{live: true, held: false, bare: false} {
		got, err := juicefsGuestMountPresentWith(presentExec(table), "sbx_held", path)
		if err != nil || got != want {
			t.Fatalf("guest mount presence for %q was %v (want %v): %v", table, got, want, err)
		}
	}
	// A guest that stacks its own pt-held tmpfs over a live transport must not
	// be able to hide it from the detach absence proof.
	if got, err := juicefsGuestMountPresentWith(presentExec(live+held), "sbx_held", path); err != nil || !got {
		t.Fatalf("a stacked placeholder masked a live virtio-fs transport: present=%v err=%v", got, err)
	}

	// 3. The attach path removes the placeholder before mounting virtio-fs, and
	//    touches nothing else that may sit at the target.
	var mountScript string
	mountExec := func(_ string, cmd []string, _ time.Duration) (any, error) {
		mountScript = cmd[2]
		return map[string]any{"exit_code": 0}, nil
	}
	if err := mountSharedVolumeInGuestWith(mountExec, func(time.Duration) {}, "sbx_held", path, "ptsv-abcd", "rw", 1, false); err != nil {
		t.Fatal(err)
	}
	_, calls, code = juicefsRunGuestScript(t, mountScript, held)
	if code != 0 || len(calls) != 3 || calls[0] != "umount "+path || !strings.Contains(calls[1], "-t virtiofs") || !strings.HasPrefix(calls[2], "ls ") {
		t.Fatalf("attach did not remove the barrier, mount virtio-fs, then prove the mount answers: exit=%d calls=%v", code, calls)
	}
	foreign := "tmpfs " + path + " tmpfs rw 0 0\n"
	_, calls, code = juicefsRunGuestScript(t, mountScript, foreign)
	if code != 0 || len(calls) != 2 || !strings.Contains(calls[0], "-t virtiofs") || !strings.HasPrefix(calls[1], "ls ") {
		t.Fatalf("attach unmounted a mount that is not the agent's own barrier, or skipped the liveness proof: exit=%d calls=%v", code, calls)
	}

	// 4. A placeholder is not a managed-volume collision, so a held path stays
	//    re-attachable.
	if collision := managedGuestVolumeMountPaths(held); len(collision) != 0 {
		t.Fatalf("the placeholder is treated as a foreign managed mount: %v", collision)
	}
}

// Separate lane databases must never collapse to one bootstrap identity.
func TestJuiceFSDeploymentLaneIdentity(t *testing.T) {
	identities := map[string]bool{}
	for environment, lane := range map[string]string{"development": "dev", "staging": "staging", "production": "prod"} {
		t.Run(environment, func(t *testing.T) {
			t.Setenv("PT_JUICEFS_ENVIRONMENT", environment)
			if juicefsDeploymentLane() != lane {
				t.Fatal("wrong deployment lane")
			}
			identity, err := juicefsMetadataIdentity("postgres://role@metadata/juicefs_" + lane + "?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600")
			if err != nil || identities[identity] {
				t.Fatalf("lane identity lost: %v", err)
			}
			identities[identity] = true
		})
	}
	for _, environment := range []string{"", "prod", "Production", "unknown"} {
		t.Setenv("PT_JUICEFS_ENVIRONMENT", environment)
		if juicefsDeploymentLane() != "" {
			t.Fatal("invalid environment accepted")
		}
		if _, err := juicefsConfigFromEnv(); err == nil {
			t.Fatal("invalid environment configured")
		}
	}
}

// Attach (and every other hydrate) compares only the hard limits with the CP's
// evidence. The accounting check lags in-flight writes by seconds, and gating
// attach on it made a volume another sandbox was writing unmountable.
func TestJuiceFSHydrateVerifiesLimitsNotLaggingAccounting(t *testing.T) {
	src := srcOf(t, "juicefs_volumes.go")
	start := strings.Index(src, "func hydrateJuiceFSVolumeForRequestWithRootRecovery(")
	end := strings.Index(src[start:], "\n}\n")
	body := src[start : start+end]
	if !strings.Contains(body, "verifyJuiceFSQuotaLimits(") || strings.Contains(body, "verifyJuiceFSQuota(") {
		t.Fatal("hydrate must verify quota limits only, never the lagging accounting check")
	}
	limits := src[strings.Index(src, "func verifyJuiceFSQuotaLimits("):]
	limits = limits[:strings.Index(limits, "\n}\n")]
	if !strings.Contains(limits, "juicefsQuotaGetPath(") || strings.Contains(limits, "juicefsQuotaCheckPath(") {
		t.Fatal("limit verification must read `quota get`, not `quota check`")
	}
}
