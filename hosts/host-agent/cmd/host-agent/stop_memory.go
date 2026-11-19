package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

// Whether a sandbox.stop saved the guest's memory, reported to the control plane
// in the stop's completion result (memorySaved; apps/api startRestore.ts).
//
// pauseAndSave downgrades a stop to disk-only on its own for many reasons: a
// resumed sandbox whose prefault was not confirmed, a wedged guest, a guest
// filesystem that would not freeze, a low data-disk reserve, a damaged rootfs, a
// VMM that stopped answering. The stop then answered `stopped` exactly like one
// that saved memory, and the owner first learned on the next start, whose answer
// says restore=disk_only. The stop's own answer now says so.
//
// Read from the stop-meta.json the next start reads, rather than threaded out of
// each downgrade path: it is the file that decides whether that start resumes
// memory or cold-boots, so the stop's answer and the start's restore can never
// disagree. No new path can forget to report it.

// stopMemorySaved reports whether the stop that left jailDir saved a memory image
// for the next start to resume. known is false when the stop-meta cannot be read
// for any reason but absence; the result is then omitted and the control plane
// reads it as unknown, never as disk-only.
//
// An absent stop-meta after a successful stop is stopWedgedDiskOnly with no shape
// to cold-boot with: torn down with no snapshot at all, so nothing was saved.
func stopMemorySaved(jailDir string) (saved, known bool) {
	b, err := os.ReadFile(filepath.Join(jailDir, "stop-snap", "stop-meta.json"))
	if errors.Is(err, fs.ErrNotExist) {
		return false, true
	}
	if err != nil {
		return false, false
	}
	var m stopSnapMeta
	if json.Unmarshal(b, &m) != nil {
		return false, false
	}
	return !m.DiskOnly, true
}

// stopCompletionResult is the result of a sandbox.stop that stopped the sandbox,
// or nil when whether it saved memory is unknown. A root-volume stop never takes a
// memory image: its next start cold-boots the volume's head.
func stopCompletionResult(sandboxID string, rootVol bool) map[string]any {
	if rootVol {
		return map[string]any{"memorySaved": false}
	}
	saved, known := stopMemorySaved(jailDirFor(sandboxID))
	if !known {
		return nil
	}
	return map[string]any{"memorySaved": saved}
}

// withStopOutcome adds to a stop's completion how it went: stopPath (normal,
// hung, vmm_wedged) and saved ("saved": the guest synced and froze first;
// "crash_consistent": what reached the block device when CH died is kept, what
// was only in guest memory is gone). The control plane tells the user from it.
func withStopOutcome(r map[string]any, o stopOutcome) map[string]any {
	if r == nil {
		r = map[string]any{}
	}
	r["stopPath"] = o.path
	r["saved"] = o.saved
	return r
}
