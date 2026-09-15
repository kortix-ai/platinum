package main

import (
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// A stop quiesces every JuiceFS attachment BEFORE the snapshot: it unmounts the
// guest's virtiofs mount and drops a read-only tmpfs placeholder over the path.
// If the stop then fails, the sandbox keeps running -- and nothing put those
// mounts back. The guest ran on with every shared volume replaced by an empty
// read-only directory, permanently and silently: the supervisors watch virtiofsd
// liveness and the root generation, neither of which changed; the stop reported
// `running`; the attachment rows still read `attached`.
//
// The object-FUSE twin has had reattachQuiescedSharedVolumes all along, and the
// comment above the quiesce claimed BOTH families were covered. Only one was.

func pauseRollbackFixture(t *testing.T, sandboxID string, paths ...string) []juicefsSandboxAttachmentState {
	t.Helper()
	old := juicefsAttachmentRoot
	juicefsAttachmentRoot = t.TempDir()
	t.Cleanup(func() { juicefsAttachmentRoot = old })

	touched := make([]juicefsSandboxAttachmentState, 0, len(paths))
	for i, path := range paths {
		id := fmt.Sprintf("att_rollback_%d", i)
		state := juicefsAttachmentState{
			Meta: juicefsAttachmentMeta{
				AttachmentID: id, VolumeID: fmt.Sprintf("vol_%d", i), OrganizationID: "org_1",
				SandboxID: sandboxID, MountPath: path, Mode: "rw",
				NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1",
			},
			VirtiofsPID: 4242, VirtiofsStart: 99, VirtiofsScope: "pt-" + id + ".scope",
			RecoveryState: "active", UpdatedAt: time.Now(),
		}
		if err := writeJuiceFSJSON(juicefsAttachmentStatePath(id), state); err != nil {
			t.Fatal(err)
		}
		touched = append(touched, juicefsSandboxAttachmentState{attachmentID: id, state: state})
	}
	return touched
}

// ownedVM registers a sandbox so the rollback's ownership check passes, and
// leaves juicefsVolumes EMPTY -- which is exactly the state of a host-agent that
// has just restarted and has not yet re-adopted its attachments. If the rollback
// consulted the registry to decide what to restore, every test below would
// restore nothing.
func ownedVM(t *testing.T, sandboxID string) *vmEntry {
	t.Helper()
	v := &vmEntry{epoch: 7, apiSock: "/tmp/api.sock", jailDir: t.TempDir()}
	vmsMu.Lock()
	vms[sandboxID] = v
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, sandboxID)
		vmsMu.Unlock()
		juicefsVolumes.Range(func(k, _ any) bool { juicefsVolumes.Delete(k); return true })
	})
	return v
}

// stubRollbackSeams replaces the guest exec and the host transport proof, and
// records every mount path the rollback published, in order.
func stubRollbackSeams(t *testing.T, proof func(juicefsAttachmentState, bool) error, exec func(string, []string, time.Duration) (any, error)) *[]string {
	t.Helper()
	oldExec, oldProof := juicefsPauseRestoreGuestExec, juicefsPauseRestoreTransportProof
	t.Cleanup(func() { juicefsPauseRestoreGuestExec, juicefsPauseRestoreTransportProof = oldExec, oldProof })

	var mu sync.Mutex
	published := []string{}
	juicefsPauseRestoreTransportProof = proof
	juicefsPauseRestoreGuestExec = func(sandboxID string, argv []string, d time.Duration) (any, error) {
		script := strings.Join(argv, " ")
		// Two scripts reach this seam: the publish (which mounts) and the
		// presence probe (which only reads /proc/mounts). Record the publishes,
		// in order, because their ORDER is part of the contract.
		if strings.Contains(script, "mount -t virtiofs") {
			mu.Lock()
			published = append(published, rollbackScriptMountPath(script))
			mu.Unlock()
		}
		return exec(sandboxID, argv, d)
	}
	return &published
}

// rollbackScriptMountPath pulls the target out of a publish script: the awk
// classifier opens with `-v p=<quoted path>`.
func rollbackScriptMountPath(script string) string {
	const marker = "-v p="
	i := strings.Index(script, marker)
	if i < 0 {
		return ""
	}
	rest := script[i+len(marker):]
	if end := strings.IndexAny(rest, " "); end > 0 {
		return strings.Trim(rest[:end], "'\"")
	}
	return ""
}

// answersMounted is a guest that accepts every publish, and then answers the
// presence probe the way the real script does: it prints the verdict word.
func answersMounted(sandboxID string, argv []string, d time.Duration) (any, error) {
	script := strings.Join(argv, " ")
	if strings.Contains(script, "printf present") {
		return map[string]any{"exit_code": float64(0), "stdout": "present"}, nil
	}
	return map[string]any{"exit_code": float64(0), "stdout": ""}, nil
}

func TestAFailedStopRestoresEveryAttachmentItTookOutOfTheGuest(t *testing.T) {
	const sbx = "sbx_rollback"
	touched := pauseRollbackFixture(t, sbx, "/mnt/data", "/mnt/data/nested", "/mnt/other")
	v := ownedVM(t, sbx)
	published := stubRollbackSeams(t,
		func(juicefsAttachmentState, bool) error { return nil }, answersMounted)

	if err := restoreQuiescedJuiceFSVolumes(sbx, v, touched, "test"); err != nil {
		t.Fatalf("the rollback left attachments degraded: %v", err)
	}
	if len(*published) != 3 {
		t.Fatalf("not every touched attachment was restored: %v", *published)
	}
	// Shallowest first, the inverse of the quiesce: a parent must be back before
	// anything nested under it is mounted inside it.
	if (*published)[0] != "/mnt/data" && (*published)[0] != "/mnt/other" {
		t.Fatalf("a nested attachment was restored before its parent: %v", *published)
	}
	for i, path := range *published {
		if path == "/mnt/data/nested" && i == 0 {
			t.Fatalf("the nested attachment was restored first: %v", *published)
		}
	}
}

// THE REVIEWER'S CASE. The registry is empty here, as it is for the whole window
// after an agent restart, and the durable records are the only evidence that
// these attachments exist at all.
func TestAFailedStopRestoresFromDurableStateWithAnEmptyRegistry(t *testing.T) {
	const sbx = "sbx_restarted"
	touched := pauseRollbackFixture(t, sbx, "/mnt/a", "/mnt/b")
	v := ownedVM(t, sbx)

	juicefsVolumes.Range(func(k, _ any) bool { juicefsVolumes.Delete(k); return true })
	published := stubRollbackSeams(t,
		func(juicefsAttachmentState, bool) error { return nil }, answersMounted)

	if err := restoreQuiescedJuiceFSVolumes(sbx, v, touched, "test"); err != nil {
		t.Fatalf("the rollback left attachments degraded: %v", err)
	}
	if len(*published) != 2 {
		t.Fatalf("a rollback that ran before adoption restored %d of 2 attachments", len(*published))
	}
}

// Re-mounting onto a dead daemon or a removed device binds the guest to a
// transport that will never answer -- strictly worse than the placeholder it
// has now. Refuse, mark it, name it, and leave the others alone.
func TestARollbackNeverRepublishesOntoATransportItCannotProveLive(t *testing.T) {
	const sbx = "sbx_dead_transport"
	touched := pauseRollbackFixture(t, sbx, "/mnt/good", "/mnt/dead")
	v := ownedVM(t, sbx)
	published := stubRollbackSeams(t, func(s juicefsAttachmentState, _ bool) error {
		if s.Meta.MountPath == "/mnt/dead" {
			return fmt.Errorf("JuiceFS persisted Cloud Hypervisor device is not live")
		}
		return nil
	}, answersMounted)

	err := restoreQuiescedJuiceFSVolumes(sbx, v, touched, "test")
	if err == nil || !strings.Contains(err.Error(), "Cloud Hypervisor device is not live") {
		t.Fatalf("the rollback did not report the attachment it could not restore: %v", err)
	}
	if len(*published) != 1 || (*published)[0] != "/mnt/good" {
		t.Fatalf("the provable attachment was not restored, or the dead one was: %v", *published)
	}
	// The unrestorable one must be durably parked for replay, not left looking
	// healthy while the guest sees a placeholder.
	for _, entry := range touched {
		if entry.state.Meta.MountPath != "/mnt/dead" {
			continue
		}
		state, readErr := readJuiceFSAttachmentState(entry.attachmentID)
		if readErr != nil {
			t.Fatal(readErr)
		}
		if state.RecoveryState != "replay_required" {
			t.Fatalf("an attachment the rollback could not restore reads %q", state.RecoveryState)
		}
	}
}

// A guest that gives no verdict has not been restored, however the silence
// arrives. It must be reported and parked, never counted as success.
func TestARollbackTreatsSilenceAsDegradedNotRestored(t *testing.T) {
	for name, exec := range map[string]func(string, []string, time.Duration) (any, error){
		"transport error": func(string, []string, time.Duration) (any, error) {
			return nil, fmt.Errorf("vsock dial: connection refused")
		},
		"exec timeout": func(string, []string, time.Duration) (any, error) {
			return map[string]any{"exit_code": float64(-1)}, nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			const sbx = "sbx_silent"
			touched := pauseRollbackFixture(t, sbx, "/mnt/quiet")
			v := ownedVM(t, sbx)
			stubRollbackSeams(t, func(juicefsAttachmentState, bool) error { return nil }, exec)

			if err := restoreQuiescedJuiceFSVolumes(sbx, v, touched, "test"); err == nil {
				t.Fatal("silence was reported as a successful restore")
			}
			state, err := readJuiceFSAttachmentState(touched[0].attachmentID)
			if err != nil {
				t.Fatal(err)
			}
			if state.RecoveryState != "replay_required" {
				t.Fatalf("a silent guest left the attachment reading %q", state.RecoveryState)
			}
		})
	}
}

// Another lifecycle owning the path -- a checkpoint barrier, a parked replay, an
// attach still in flight -- means this rollback is not the thing that took the
// mount away. Publishing over it would break whatever that is, mid-flight.
func TestARollbackSkipsAnAttachmentAnotherLifecycleOwns(t *testing.T) {
	for _, owned := range []string{"checkpoint_quiesced", "replay_required", "attaching", "quota_repair_required"} {
		t.Run(owned, func(t *testing.T) {
			const sbx = "sbx_owned"
			touched := pauseRollbackFixture(t, sbx, "/mnt/busy")
			v := ownedVM(t, sbx)

			state := touched[0].state
			state.RecoveryState = owned
			if err := writeJuiceFSJSON(juicefsAttachmentStatePath(touched[0].attachmentID), state); err != nil {
				t.Fatal(err)
			}
			published := stubRollbackSeams(t,
				func(juicefsAttachmentState, bool) error { return nil }, answersMounted)

			if err := restoreQuiescedJuiceFSVolumes(sbx, v, touched, "test"); err == nil {
				t.Fatal("the rollback claimed success over an attachment it did not restore")
			}
			if len(*published) != 0 {
				t.Fatalf("the rollback published over a %s attachment", owned)
			}
		})
	}
}

// A different boot owns the sandbox now, so its start replay owns the
// attachments. Publishing into it would publish into a guest that never lost
// them.
func TestARollbackDoesNothingOnceAnotherBootOwnsTheSandbox(t *testing.T) {
	const sbx = "sbx_moved"
	touched := pauseRollbackFixture(t, sbx, "/mnt/gone")
	v := ownedVM(t, sbx)
	published := stubRollbackSeams(t,
		func(juicefsAttachmentState, bool) error { return nil }, answersMounted)

	vmsMu.Lock()
	vms[sbx] = &vmEntry{epoch: v.epoch + 1}
	vmsMu.Unlock()

	if err := restoreQuiescedJuiceFSVolumes(sbx, v, touched, "test"); err == nil {
		t.Fatal("the rollback ran against a sandbox it no longer owns")
	}
	if len(*published) != 0 {
		t.Fatalf("the rollback published into another boot: %v", *published)
	}
}

// The quiesce is what tells the rollback what to put back, so it has to report
// the attachment it FAILED on too: exit 85 means umount(8) succeeded and only
// the read-only barrier did not go back, which leaves the guest writing onto its
// own root disk through a path it believes is shared.
func TestTheQuiesceReportsTheAttachmentItFailedOn(t *testing.T) {
	src, err := os.ReadFile("juicefs_volumes.go")
	if err != nil {
		t.Fatal(err)
	}
	body := funcBody(t, string(src), "func quiesceJuiceFSVolumesForPause(")
	if !strings.Contains(body, "touched = append(touched, entry)\n\t\t\treturn touched,") {
		t.Fatal("the quiesce drops the attachment it failed on, so the rollback cannot restore it")
	}
	if !strings.Contains(body, "if present {") {
		t.Fatal("the quiesce reports attachments it did not actually unmount")
	}
}

// Pin the wiring: every pause exit that leaves the sandbox RUNNING must restore
// the JuiceFS family, and the one that tears the VM down must not.
func TestEveryFailedStopThatKeepsTheSandboxRunningRestoresJuiceFS(t *testing.T) {
	src, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	body := funcBody(t, string(src), "func pauseAndSave(")
	if n := strings.Count(body, "restoreQuiescedJuiceFSVolumes("); n < 3 {
		t.Fatalf("only %d of the three sandbox-still-running exits restore JuiceFS attachments", n)
	}
	// The disk-only degrade discards the VM, so start replay owns the
	// attachments and a rollback there would publish into a guest that is gone.
	diskOnly := body[strings.Index(body, "errJuiceFSGuestUnmountIndeterminate"):]
	if end := strings.Index(diskOnly, "quiesceSharedVolumesForPause"); end > 0 {
		diskOnly = diskOnly[:end]
	}
	if strings.Contains(diskOnly[:strings.Index(diskOnly, "return stopDiskOnly")], "restoreQuiescedJuiceFSVolumes(") {
		t.Fatal("the disk-only degrade publishes into a guest that is being torn down")
	}
}
