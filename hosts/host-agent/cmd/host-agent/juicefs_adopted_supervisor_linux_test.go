//go:build linux

package main

import (
	"os"
	"testing"
	"time"
)

func TestJuiceFSAdoptedSupervisorRechecksAttachmentOwnershipAfterDetach(t *testing.T) {
	for _, transition := range []string{"stopping", "removed", "replaced"} {
		t.Run(transition, func(t *testing.T) {
			withAttachmentRoot(t, t.TempDir())
			meta := juicefsResumeDetachTestMeta("att_inherited_watch_race")
			m := &juicefsVolumeMount{meta: meta, done: make(chan struct{}), adoptedWatching: true}
			juicefsVolumes.Store(meta.AttachmentID, m)
			t.Cleanup(func() { juicefsVolumes.Delete(meta.AttachmentID) })
			if err := writeJuiceFSAttachmentState(m, "active", ""); err != nil {
				t.Fatal(err)
			}
			unlock := juicefsAttachmentLock(meta.AttachmentID)
			go juicefsSuperviseAdoptedVirtiofs(m)
			select {
			case <-m.done:
				unlock()
				t.Fatal("inherited watcher crossed an active detach's attachment lock")
			case <-time.After(50 * time.Millisecond):
			}
			switch transition {
			case "stopping":
				m.mu.Lock()
				m.stopping = true
				m.mu.Unlock()
			case "removed":
				juicefsVolumes.Delete(meta.AttachmentID)
			case "replaced":
				juicefsVolumes.Store(meta.AttachmentID, &juicefsVolumeMount{meta: meta, generation: 2})
			}
			if err := juicefsRemoveAttachmentState(meta.AttachmentID); err != nil {
				unlock()
				t.Fatal(err)
			}
			unlock()
			select {
			case <-m.done:
			case <-time.After(2 * time.Second):
				t.Fatal("inherited watcher did not retire after losing attachment ownership")
			}
			if _, err := os.Stat(juicefsAttachmentStatePath(meta.AttachmentID)); !os.IsNotExist(err) {
				t.Fatalf("stale inherited watcher recreated detached state: %v", err)
			}
		})
	}
}
