package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Leftovers of the stop snapshot restore transaction (stop_snapshot_restore.go):
//
//   - .stop-snap-restore-<generation>-XXXX/  a candidate. A fetch materializes a
//     full rootfs + memory image into it before publication; a host crash or
//     SIGKILL mid-materialize leaves it behind with no journal naming it.
//   - .stop-snap-broken-<unixnano>/  snapshot state quarantined by recovery
//     (or an orphan candidate that still held an old generation backup). It
//     can hold the only copy of the guest's newest disk (a local capture not
//     yet uploaded when rollback failed), so the NEWEST one of a jail is never
//     removed on a timer: it goes when the sandbox's jail is deleted. Older
//     ones are removed after brokenSnapshotStateRetention.
//   - .stop-snap-restore.json.new.*  a journal write interrupted before its
//     rename.
const (
	snapshotRestoreCandidatePrefix  = ".stop-snap-restore-"
	snapshotBrokenStatePrefix       = ".stop-snap-broken-"
	snapshotRestoreJournalTmpPrefix = stopSnapRestoreJournalName + ".new."

	// A candidate is only ever in use by a command in flight (fetch timeouts are
	// 25-30 min); three hours is far past any of them.
	staleSnapshotRestoreCandidateAge = 3 * time.Hour
	brokenSnapshotStateRetention     = 24 * time.Hour
)

func snapshotRestoreAge(path string) time.Duration {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return time.Since(info.ModTime())
}

// quarantineSnapshotState moves every piece of a jail's stop snapshot state
// that an untrustworthy transaction may have touched into a fresh
// .stop-snap-broken-* directory, with a reason.txt, and leaves the jail with no
// live generation. It only renames: nothing is deleted here, so an operator can
// salvage the old generation. The journal moves last, so a crash part-way
// through leaves the journal in place and the next recovery quarantines the
// remainder. The caller holds the snapshot lifecycle lock and has checked that
// the sandbox is not running.
func quarantineSnapshotState(jailDir, reason string) error {
	broken, err := newBrokenSnapshotStateDir(jailDir)
	if err != nil {
		return fmt.Errorf("quarantine stop snapshot state (%s): %w", reason, err)
	}
	_ = os.WriteFile(filepath.Join(broken, "reason.txt"), []byte(reason+"\n"), 0o600)
	entries, err := os.ReadDir(jailDir)
	if err != nil {
		return fmt.Errorf("quarantine stop snapshot state (%s): %w", reason, err)
	}
	var moves []string
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), snapshotRestoreCandidatePrefix) {
			moves = append(moves, entry.Name())
		}
	}
	moves = append(moves, "rootfs.ext4", "rootfs.ext4.manifest-etag", "rootfs.ext4.manifest-sha256", "stop-snap")
	for _, name := range moves {
		if err := os.Rename(filepath.Join(jailDir, name), filepath.Join(broken, name)); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("quarantine stop snapshot state (%s): move %s: %w", reason, name, err)
		}
	}
	if err := os.Rename(snapshotRestoreJournalPath(jailDir), filepath.Join(broken, "journal.json")); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("quarantine stop snapshot state (%s): move journal: %w", reason, err)
	}
	if err := syncDirectory(broken); err != nil {
		return fmt.Errorf("quarantine stop snapshot state (%s): %w", reason, err)
	}
	if err := syncDirectory(jailDir); err != nil {
		return fmt.Errorf("quarantine stop snapshot state (%s): %w", reason, err)
	}
	size := snapshotStateBytes(broken)
	log.Printf("[host-agent] ERROR sandbox %s: stop snapshot state QUARANTINED in %s (%d bytes, reason: %s); kept until the sandbox is deleted, the next start fetches the authoritative generation", filepath.Base(jailDir), broken, size, reason)
	reportSnapshotStateQuarantined(jailDir, broken, reason, size)
	return nil
}

// snapshotStateQuarantinedCause is the host event cause the control plane maps
// to snapshot_state_quarantined.
const snapshotStateQuarantinedCause = "snapshot-state-quarantined"

// reportSnapshotStateQuarantined tells the control plane that a jail's snapshot
// state now sits in a quarantine directory, which nothing else there accounts
// for or evicts. It rides the transport event endpoint (see
// postGuestStateEvent). The request is built here, reading cpURL, hostID
// and the key on the caller's goroutine, and only sent on its own: every caller
// holds the snapshot lifecycle lock or runs the boot sweep before polling, and
// neither may wait on the control plane. Best-effort; a failure is logged.
func reportSnapshotStateQuarantined(jailDir, broken, reason string, size int64) {
	sandboxID := filepath.Base(jailDir)
	body, _ := json.Marshal(map[string]any{
		"cause":  snapshotStateQuarantinedCause,
		"detail": fmt.Sprintf("%d bytes in %s: %s", size, filepath.Base(broken), reason),
	})
	req, err := http.NewRequest("POST", cpURL+transportEventPath(sandboxID), bytes.NewReader(body))
	if err != nil {
		log.Printf("[host-agent] sandbox %s: could not report quarantined snapshot state: %v", sandboxID, err)
		return
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	req.Header.Set("Content-Type", "application/json")
	go func() {
		resp, err := (&http.Client{Transport: cpTransport, Timeout: 30 * time.Second}).Do(req)
		if err != nil {
			log.Printf("[host-agent] sandbox %s: could not report quarantined snapshot state: %v", sandboxID, err)
			return
		}
		_ = resp.Body.Close()
		if resp.StatusCode >= 300 {
			log.Printf("[host-agent] sandbox %s: could not report quarantined snapshot state: HTTP %d", sandboxID, resp.StatusCode)
		}
	}()
}

func newBrokenSnapshotStateDir(jailDir string) (string, error) {
	for attempt := 0; attempt < 16; attempt++ {
		dir := filepath.Join(jailDir, fmt.Sprintf("%s%d", snapshotBrokenStatePrefix, time.Now().UnixNano()))
		err := os.Mkdir(dir, 0o700)
		if err == nil {
			return dir, nil
		}
		if !os.IsExist(err) {
			return "", err
		}
	}
	return "", errors.New("could not allocate a quarantine directory")
}

// restoreCandidateHoldsBackup reports whether a candidate may hold the only
// copy of an old generation (publication moves the live pair into old-*).
// Unreadable directories are assumed to hold one.
func restoreCandidateHoldsBackup(candidate string) bool {
	info, err := os.Lstat(candidate)
	if err != nil || !info.IsDir() {
		return false
	}
	entries, err := os.ReadDir(candidate)
	if err != nil {
		return true
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "old-") {
			return true
		}
	}
	return false
}

// removeOrphanRestoreCandidate removes a candidate no journal names. A journal
// always outlives the old-* backups it moved (recovery removes the candidate
// before the journal, quarantine moves the journal last), so an orphan should
// never hold one; if it does anyway it is moved to a quarantine directory, not
// deleted.
func removeOrphanRestoreCandidate(jailDir, candidate string) error {
	if restoreCandidateHoldsBackup(candidate) {
		broken, err := newBrokenSnapshotStateDir(jailDir)
		if err != nil {
			return err
		}
		_ = os.WriteFile(filepath.Join(broken, "reason.txt"), []byte("orphan restore candidate holds an old generation backup\n"), 0o600)
		if err := os.Rename(candidate, filepath.Join(broken, filepath.Base(candidate))); err != nil {
			return err
		}
		size := snapshotStateBytes(broken)
		log.Printf("[host-agent] ERROR sandbox %s: stop snapshot state QUARANTINED in %s (%d bytes, reason: orphan restore candidate %s holds an old generation backup); kept until the sandbox is deleted", filepath.Base(jailDir), broken, size, filepath.Base(candidate))
		if err := syncDirectory(jailDir); err != nil {
			return err
		}
		reportSnapshotStateQuarantined(jailDir, broken, fmt.Sprintf("orphan restore candidate %s holds an old generation backup", filepath.Base(candidate)), size)
		return nil
	}
	return os.RemoveAll(candidate)
}

// snapshotStateBytes is the apparent size of everything under dir, for the
// quarantine log line.
func snapshotStateBytes(dir string) int64 {
	var total int64
	_ = filepath.WalkDir(dir, func(_ string, entry os.DirEntry, err error) error {
		if err == nil && entry.Type().IsRegular() {
			if info, infoErr := entry.Info(); infoErr == nil {
				total += info.Size()
			}
		}
		return nil
	})
	return total
}

func brokenSnapshotStateOrder(path string) int64 {
	if n, err := strconv.ParseInt(strings.TrimPrefix(filepath.Base(path), snapshotBrokenStatePrefix), 10, 64); err == nil {
		return n
	}
	if info, err := os.Lstat(path); err == nil {
		return info.ModTime().UnixNano()
	}
	return 0
}

// expiredBrokenSnapshotStateDirs lists a jail's quarantine directories that a
// timer may remove: older than brokenSnapshotStateRetention and not the newest
// one. The newest may hold the only copy of the guest's latest disk and is
// only ever removed with the jail itself.
func expiredBrokenSnapshotStateDirs(jailDir string) []string {
	broken := listSnapshotRestoreLeftovers(jailDir).broken
	if len(broken) < 2 {
		return nil
	}
	newest := broken[0]
	for _, dir := range broken[1:] {
		if brokenSnapshotStateOrder(dir) > brokenSnapshotStateOrder(newest) {
			newest = dir
		}
	}
	var expired []string
	for _, dir := range broken {
		if dir != newest && snapshotRestoreAge(dir) > brokenSnapshotStateRetention {
			expired = append(expired, dir)
		}
	}
	return expired
}

type snapshotRestoreLeftovers struct {
	candidates, broken, journalTmp []string
}

func listSnapshotRestoreLeftovers(jailDir string) snapshotRestoreLeftovers {
	var found snapshotRestoreLeftovers
	entries, err := os.ReadDir(jailDir)
	if err != nil {
		return found
	}
	for _, entry := range entries {
		path := filepath.Join(jailDir, entry.Name())
		switch {
		case strings.HasPrefix(entry.Name(), snapshotRestoreCandidatePrefix):
			found.candidates = append(found.candidates, path)
		case strings.HasPrefix(entry.Name(), snapshotBrokenStatePrefix):
			found.broken = append(found.broken, path)
		case strings.HasPrefix(entry.Name(), snapshotRestoreJournalTmpPrefix):
			found.journalTmp = append(found.journalTmp, path)
		}
	}
	return found
}

// sweepInterruptedSnapshotRestores runs once at boot, before command polling.
// For every jail it converges an interrupted publication, then removes every
// restore candidate: nothing can be materializing before polling starts (the
// same argument as sweepSnapUploadStaging). Quarantine directories older than
// brokenSnapshotStateRetention are removed, except each jail's newest.
func sweepInterruptedSnapshotRestores() {
	vmsRoot := filepath.Join(dataRoot, "vms")
	entries, err := os.ReadDir(vmsRoot)
	if err != nil {
		return
	}
	recovered, candidates, broken := 0, 0, 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		id := entry.Name()
		jailDir := filepath.Join(vmsRoot, id)
		func() {
			unlock := lockSnapLifecycle(id)
			defer unlock()
			if _, err := os.Lstat(snapshotRestoreJournalPath(jailDir)); !os.IsNotExist(err) {
				if err := recoverSnapshotRestoreTransaction(id, jailDir); err != nil {
					log.Printf("[host-agent] sandbox %s: interrupted snapshot restore not recovered at boot: %v", id, err)
					return
				}
				recovered++
			}
			if _, err := os.Lstat(snapshotRestoreJournalPath(jailDir)); !os.IsNotExist(err) {
				return // a journal still owns its candidate
			}
			leftovers := listSnapshotRestoreLeftovers(jailDir)
			for _, candidate := range leftovers.candidates {
				if err := removeOrphanRestoreCandidate(jailDir, candidate); err != nil {
					log.Printf("[host-agent] sandbox %s: orphan restore candidate %s not removed: %v", id, filepath.Base(candidate), err)
					continue
				}
				candidates++
			}
			for _, tmp := range leftovers.journalTmp {
				_ = os.Remove(tmp)
			}
			for _, dir := range expiredBrokenSnapshotStateDirs(jailDir) {
				if os.RemoveAll(dir) == nil {
					broken++
				}
			}
		}()
	}
	if recovered > 0 || candidates > 0 || broken > 0 {
		log.Printf("[host-agent] boot snapshot restore sweep: recovered %d transaction(s), cleared %d orphan candidate(s), removed %d expired quarantine dir(s)", recovered, candidates, broken)
	}
}

// sweepStaleSnapshotRestoreCandidates is the periodic half of the boot sweep,
// for candidates orphaned by a failure the agent survived. It never touches a
// sandbox with a command in flight, a sandbox whose lifecycle lock is held, a
// candidate the jail's journal names (or any candidate when the journal cannot
// be read: recovery owns that jail), or a candidate younger than
// staleSnapshotRestoreCandidateAge. Quarantine directories older than
// brokenSnapshotStateRetention are removed under the same rules, except each
// jail's newest, which stays until the sandbox is deleted. Returns the
// number of candidates and quarantine directories removed.
func sweepStaleSnapshotRestoreCandidates() (removed int) {
	vmsRoot := filepath.Join(dataRoot, "vms")
	entries, err := os.ReadDir(vmsRoot)
	if err != nil {
		return 0
	}
	candidates, broken := 0, 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		id := entry.Name()
		jailDir := filepath.Join(vmsRoot, id)
		if leftovers := listSnapshotRestoreLeftovers(jailDir); len(leftovers.candidates) == 0 && len(leftovers.broken) == 0 && len(leftovers.journalTmp) == 0 {
			continue
		}
		if sandboxBusy(id) {
			continue
		}
		mu := getSnapStagingLock(id)
		if !mu.TryLock() {
			continue
		}
		func() {
			defer mu.Unlock()
			journalCandidate := ""
			if _, err := os.Lstat(snapshotRestoreJournalPath(jailDir)); !os.IsNotExist(err) {
				_, named, loadErr := loadRestoreJournal(jailDir)
				if loadErr != nil {
					return
				}
				journalCandidate = named
			}
			leftovers := listSnapshotRestoreLeftovers(jailDir)
			for _, candidate := range leftovers.candidates {
				if candidate == journalCandidate || snapshotRestoreAge(candidate) <= staleSnapshotRestoreCandidateAge {
					continue
				}
				if err := removeOrphanRestoreCandidate(jailDir, candidate); err != nil {
					log.Printf("[host-agent] sandbox %s: stale restore candidate %s not removed: %v", id, filepath.Base(candidate), err)
					continue
				}
				candidates++
			}
			for _, tmp := range leftovers.journalTmp {
				if snapshotRestoreAge(tmp) > staleSnapshotRestoreCandidateAge {
					_ = os.Remove(tmp)
				}
			}
			for _, dir := range expiredBrokenSnapshotStateDirs(jailDir) {
				if os.RemoveAll(dir) == nil {
					broken++
				}
			}
		}()
	}
	if candidates > 0 || broken > 0 {
		log.Printf("[host-agent] snapshot restore sweep: removed %d stale candidate(s), %d expired quarantine dir(s)", candidates, broken)
	}
	return candidates + broken
}
