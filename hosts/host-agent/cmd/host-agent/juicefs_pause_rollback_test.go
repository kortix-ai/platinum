package main

import (
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

// A stop takes every JuiceFS attachment out of the running guest before the
// snapshot: it unmounts the guest's virtiofs mount AND pulls the PCI device,
// killing the daemon behind it. If the stop then fails, the sandbox keeps
// running -- and whatever the quiesce already did has to be undone, or the guest
// is left with a read-only placeholder over each volume and no device behind it.
//
// This file pins WHAT the rollback is driven by. The rebuild mechanism itself
// (drop the registry entry, re-run start-time replay) is pinned next door in
// juicefs_wedge_test.go; the bug this file exists for is that the rollback used
// to decide what to rebuild by scanning the in-memory registry, which is empty
// for the whole window after an agent restart.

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

// ownedVM registers a sandbox so the rollback's ownership check passes. It
// leaves juicefsVolumes EMPTY, which is exactly the state of a host-agent that
// has restarted and not yet re-adopted its attachments.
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

// THE DEFECT. With an empty registry the old rollback found nothing to drop,
// returned early, and never ran the replay -- so a stop that failed in the
// window after an agent restart left the running guest holding a placeholder
// over every volume, with the device gone, for ever. The quiesce reads durable
// state, so it really had unmounted and unplugged all of them.
//
// Reaching the replay is the whole assertion: it fails here (no real guest, no
// Cloud Hypervisor), and an error is proof it was ATTEMPTED. The early return
// returned nil.
func TestARollbackAfterAnAgentRestartStillRebuildsEveryAttachment(t *testing.T) {
	const sbx = "sbx_restarted"
	touched := pauseRollbackFixture(t, sbx, "/mnt/a", "/mnt/b")
	v := ownedVM(t, sbx)

	juicefsVolumes.Range(func(k, _ any) bool { juicefsVolumes.Delete(k); return true })
	if err := reattachQuiescedJuiceFSVolumes(sbx, v, touched, "test"); err == nil {
		t.Fatal("a rollback with an empty registry returned success without rebuilding anything")
	}
}

// And the converse: nothing touched means nothing to rebuild, so the rollback
// must not drag the whole sandbox through a replay it did not ask for.
func TestARollbackWithNothingTouchedDoesNothing(t *testing.T) {
	const sbx = "sbx_untouched"
	pauseRollbackFixture(t, sbx, "/mnt/a")
	v := ownedVM(t, sbx)

	if err := reattachQuiescedJuiceFSVolumes(sbx, v, nil, "test"); err != nil {
		t.Fatalf("a rollback with an empty touched list ran a replay anyway: %v", err)
	}
}

// Another boot owns the sandbox now, so its own start replay owns these
// attachments; rebuilding into it would fight that.
func TestARollbackDoesNothingOnceAnotherBootOwnsTheSandbox(t *testing.T) {
	const sbx = "sbx_moved"
	touched := pauseRollbackFixture(t, sbx, "/mnt/gone")
	v := ownedVM(t, sbx)

	vmsMu.Lock()
	vms[sbx] = &vmEntry{epoch: v.epoch + 1}
	vmsMu.Unlock()

	err := reattachQuiescedJuiceFSVolumes(sbx, v, touched, "test")
	if err == nil || !strings.Contains(err.Error(), "ownership") {
		t.Fatalf("the rollback ran against a sandbox it no longer owns: %v", err)
	}
}

// Replay SKIPS any attachment it finds live in the registry, so a stale entry
// left behind would silently exclude that attachment from the rebuild. The
// registry is still cleared -- it just no longer decides whether to run.
func TestARollbackClearsTheRegistrySoReplayDoesNotSkipTheAttachment(t *testing.T) {
	const sbx = "sbx_stale_entry"
	touched := pauseRollbackFixture(t, sbx, "/mnt/stale")
	v := ownedVM(t, sbx)

	id := touched[0].attachmentID
	juicefsVolumes.Store(id, &juicefsVolumeMount{meta: touched[0].state.Meta})
	_ = reattachQuiescedJuiceFSVolumes(sbx, v, touched, "test")

	if _, still := juicefsVolumes.Load(id); still {
		t.Fatal("the rollback left a live registry entry, so start replay skips the attachment it was meant to rebuild")
	}
}

// A registry entry belonging to a DIFFERENT sandbox must survive: attachment ids
// are the key, and dropping someone else's live mount would tear down a mount
// this stop never touched.
func TestARollbackNeverDropsAnotherSandboxsRegistryEntry(t *testing.T) {
	const sbx = "sbx_owner"
	touched := pauseRollbackFixture(t, sbx, "/mnt/mine")
	v := ownedVM(t, sbx)

	id := touched[0].attachmentID
	foreign := touched[0].state.Meta
	foreign.SandboxID = "sbx_someone_else"
	juicefsVolumes.Store(id, &juicefsVolumeMount{meta: foreign})
	_ = reattachQuiescedJuiceFSVolumes(sbx, v, touched, "test")

	if _, still := juicefsVolumes.Load(id); !still {
		t.Fatal("the rollback dropped a registry entry owned by another sandbox")
	}
}

// The quiesce is what tells the rollback what to put back, so it has to report
// the attachment it FAILED on: by then that attachment's guest mount is gone, or
// its device is, or both, and skipping it would leave exactly the one the
// failure touched most recently as a placeholder with nothing behind it.
func TestTheQuiesceReportsEveryAttachmentItReachedIncludingTheFailingOne(t *testing.T) {
	src, err := os.ReadFile("juicefs_volumes.go")
	if err != nil {
		t.Fatal(err)
	}
	body := funcBody(t, string(src), "func quiesceJuiceFSVolumesForPause(")
	if strings.Count(body, "touched = append(touched, entry)") != 3 {
		t.Fatal("the quiesce does not report every attachment it reached; a rollback cannot restore what it is not told about")
	}
	for _, exit := range []string{
		"return touched, fmt.Errorf(\"JuiceFS attachment %s pause quiesce: %w\"",
		"return touched, err",
		"return touched, nil",
	} {
		if !strings.Contains(body, exit) {
			t.Fatalf("a quiesce exit drops the touched list: %q", exit)
		}
	}
	// And it must still come from the durable records, not the registry.
	if !strings.Contains(body, "juicefsAttachmentStatesForSandbox(sandboxID)") {
		t.Fatal("the quiesce no longer reads durable attachment state")
	}
}
