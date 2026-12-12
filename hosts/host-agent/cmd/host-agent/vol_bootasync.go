package main

import (
	"context"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A create's volume devices open beside the rest of its boot preparation
// (the template check, the rootfs clone) instead of before it: the opens are
// the volume daemon's work and the clone is the filesystem's, and nothing in
// one waits for the other. startVMAt waits for the opens once the rootfs is
// cloned, before it builds the disk list. Rig 2026-11-07: open=61ms ran ahead
// of a 19-40 ms clone on every create with a volume.
//
// Only a boot without a root volume: the root disk decides whether there is a
// rootfs to clone at all, so its open still runs first.

type volBootPrep struct {
	done chan struct{}
	err  error
}

// volBootPreps: the opens of each sandbox's create in flight, under volBootMu.
var volBootPreps = map[string]*volBootPrep{}

// volBootPrepAsyncOK reports whether a boot's opens may run beside its
// preparation: there are some, and none is the root disk.
func volBootPrepAsyncOK(mounts []vold.VolMount) bool {
	if len(mounts) == 0 {
		return false
	}
	for _, m := range mounts {
		if m.Root {
			return false
		}
	}
	return true
}

// volPrepareBootAsync starts volPrepareBoot for sandboxID. Its outcome is read
// by volAwaitBootPrepare; volDropBootPrepare forgets it.
func volPrepareBootAsync(ctx context.Context, sandboxID string, mounts []vold.VolMount) {
	p := &volBootPrep{done: make(chan struct{})}
	volBootMu.Lock()
	volBootPreps[sandboxID] = p
	volBootMu.Unlock()
	go func() {
		defer close(p.done)
		p.err = volPrepareBoot(ctx, sandboxID, mounts)
	}()
}

// volAwaitBootPrepare waits for the opens volPrepareBootAsync started for
// sandboxID and returns their error; nil when none were started. Every boot
// attempt may ask: the outcome is kept until volDropBootPrepare.
func volAwaitBootPrepare(sandboxID string) error {
	volBootMu.Lock()
	p := volBootPreps[sandboxID]
	volBootMu.Unlock()
	if p == nil {
		return nil
	}
	<-p.done
	return p.err
}

// volDropBootPrepare forgets the sandbox's opens (after waiting for them).
func volDropBootPrepare(sandboxID string) {
	_ = volAwaitBootPrepare(sandboxID)
	volBootMu.Lock()
	delete(volBootPreps, sandboxID)
	volBootMu.Unlock()
}

// volAbandonBootPrepare is a create that stopped before its boot: the opens
// are waited for, and whatever they opened is closed as a failed boot's is.
func volAbandonBootPrepare(sandboxID string) {
	volBootMu.Lock()
	p := volBootPreps[sandboxID]
	volBootMu.Unlock()
	if p == nil {
		return
	}
	volDropBootPrepare(sandboxID)
	volAbortBoot(sandboxID)
}
