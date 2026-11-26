package main

// One capture for a fork fan-out.
//
// Every POST /fork enqueues its own sandbox.snapshot, and the per-source mutex
// (see the sandbox.snapshot case in main.go) ran them strictly one after another:
// N forks of one parent were N guest syncs, N pauses, N reflinks of its rootfs,
// the parent frozen N times, and the Nth child's snapshot queued behind N-1
// others. Load lane 2026-10-17, 20 forks at once: the 20 snapshot commands were
// created within 32 ms and finished over 0.95 s; at 36, over 2.3 s. The fork
// call itself (p99) went from 93 ms alone to 1.0 s at 20 and 2.1 s at 36.
//
// A capture whose guest sync began AFTER a command reached this host already
// holds everything that command's caller had written when it asked, which is all
// a point-in-time fork promises: the snapshot point falls inside the request.
// Such a command does not capture again. It gets its own snapshot directory whose
// files are hard links to that capture's: those files are never written once
// the capture returns (a clone or restore reflinks the rootfs OUT of the
// directory), and snapshot.delete of either id leaves the other whole.
//
// Only plain captures are shared. A scrubbed one (scrubEnv, clearTmp,
// clearSshKeys) asked the guest to remove material first: a plain request must
// not receive a scrubbed image, and a scrub request must never be answered with
// an image nobody scrubbed.

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type snapshotRequest struct {
	SandboxID    string
	SnapshotID   string
	ScrubEnv     []string
	ClearTmp     bool
	ClearSSHKeys bool
}

func (r snapshotRequest) plain() bool {
	return len(r.ScrubEnv) == 0 && !r.ClearTmp && !r.ClearSSHKeys
}

type sharedCapture struct {
	snapshotID string
	began      time.Time // before the capture's guest sync: a lower bound on its snapshot point
}

var (
	sharedCapturesMu sync.Mutex
	sharedCaptures   = map[string]sharedCapture{} // source sandbox id -> its latest plain capture
)

// sharedCaptureTTL bounds how long an entry is kept. Correctness never depends on
// it (a command can only share a capture that began after it arrived); it only
// keeps the map from holding one entry per sandbox that was ever snapshotted.
const sharedCaptureTTL = time.Minute

// captureSnapshot is snapshotVM; a var so the tests can stand in for the VM.
var captureSnapshot = snapshotVM

// takeSnapshot serves one sandbox.snapshot command that reached this host at
// `arrived`. It holds the per-source mutex for the whole call, so at most one
// capture of a VM runs at a time (two ch-remote pauses collide with
// InvalidStateTransition(Paused, Paused)).
func takeSnapshot(req snapshotRequest, arrived time.Time) (any, error) {
	mu, release := snapTemplateLock("snap:" + req.SandboxID)
	mu.Lock()
	defer release() // unlock + reap the per-sandbox map entry
	if req.plain() {
		if base, ok := captureSince(req.SandboxID, arrived); ok {
			res, err := linkSnapshot(req.SandboxID, base, req.SnapshotID)
			if err == nil {
				return res, nil
			}
			// The base went away under us (deleted, reaped): capture for real.
			log.Printf("[snapshot] %s: sharing capture %s for %s failed (%v); capturing", req.SandboxID, base, req.SnapshotID, err)
		}
	}
	began := time.Now()
	res, err := captureSnapshot(req.SandboxID, req.SnapshotID, req.ScrubEnv, req.ClearTmp, req.ClearSSHKeys)
	if err == nil && req.plain() {
		rememberCapture(req.SandboxID, req.SnapshotID, began)
	}
	return res, err
}

// captureSince is the source's latest plain capture if it began after `arrived`.
func captureSince(sandboxID string, arrived time.Time) (string, bool) {
	sharedCapturesMu.Lock()
	defer sharedCapturesMu.Unlock()
	c, ok := sharedCaptures[sandboxID]
	if !ok || !c.began.After(arrived) {
		return "", false
	}
	return c.snapshotID, true
}

func rememberCapture(sandboxID, snapshotID string, began time.Time) {
	sharedCapturesMu.Lock()
	defer sharedCapturesMu.Unlock()
	for id, c := range sharedCaptures {
		if time.Since(c.began) > sharedCaptureTTL {
			delete(sharedCaptures, id)
		}
	}
	sharedCaptures[sandboxID] = sharedCapture{snapshotID: snapshotID, began: began}
}

// linkSnapshot makes snapshotID a second name for base: its own directory, every
// file a hard link to base's. All or nothing: a partial directory is removed.
func linkSnapshot(sandboxID, base, snapshotID string) (map[string]any, error) {
	start := time.Now()
	root := filepath.Join(dataRoot, "snapshots", sandboxID)
	from, to := filepath.Join(root, base), filepath.Join(root, snapshotID)
	ents, err := os.ReadDir(from)
	if err != nil {
		return nil, err
	}
	if len(ents) == 0 {
		return nil, fmt.Errorf("capture %s is empty", base)
	}
	if err := os.MkdirAll(to, 0755); err != nil {
		return nil, err
	}
	for _, e := range ents {
		if !e.Type().IsRegular() {
			os.RemoveAll(to)
			return nil, fmt.Errorf("capture %s holds %s, not a regular file", base, e.Name())
		}
		if err := os.Link(filepath.Join(from, e.Name()), filepath.Join(to, e.Name())); err != nil {
			os.RemoveAll(to)
			return nil, err
		}
	}
	size, allocated, manifestHash, err := snapshotDirSummary(to)
	if err != nil {
		os.RemoveAll(to)
		return nil, err
	}
	took := time.Since(start)
	log.Printf("[host-agent] sandbox %s snapshot %s shares capture %s (%s, size=%d)", sandboxID, snapshotID, base, took, size)
	return map[string]any{"path": to, "sizeBytes": size, "allocatedBytes": allocated, "tookMs": took.Milliseconds(),
		"manifestHash": manifestHash, "sharedCapture": base}, nil
}
