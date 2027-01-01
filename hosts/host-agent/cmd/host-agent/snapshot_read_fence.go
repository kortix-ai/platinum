package main

import "sync/atomic"

// Enabled by flags.snapshot_read_fence on the heartbeat; absent keeps the last
// value. Writers always take this lock so toggling cannot split their fence.
var snapshotReadFence atomic.Bool

func noteSnapshotReadFence(v *bool) {
	if v != nil {
		snapshotReadFence.Store(*v)
	}
}

func lockSnapshotFiles(source string) func() {
	// ponytail: serialize readers per source; use a reader/writer fence if
	// concurrent creates from one snapshot become a measured bottleneck.
	mu, release := snapTemplateLock("snapshot-files:" + source)
	mu.Lock()
	return release
}

func holdSnapshotRead(source string) func() {
	if !snapshotReadFence.Load() {
		return func() {}
	}
	return lockSnapshotFiles(source)
}
