package main

import (
	"fmt"
	"os"
	"path/filepath"
)

// unarchiveInProgressMarker names the file that records "a tar is currently
// writing into this jaildir". It lives inside the jaildir, so it is removed
// along with the directory and survives a host restart exactly as the partial
// extraction it describes does.
const unarchiveInProgressMarker = ".unarchive-in-progress"

// beginUnarchiveExtraction claims the jaildir for an extraction and hands back
// the release. The marker is what later lets a retry tell tar's own half-written
// rootfs apart from a disk a guest wrote — the two are identical on disk.
func beginUnarchiveExtraction(jailDir string) (done func(error), err error) {
	if err := os.MkdirAll(jailDir, chPerVMPrivateDirPerm()); err != nil {
		return nil, fmt.Errorf("unarchive marker: %w", err)
	}
	marker := filepath.Join(jailDir, unarchiveInProgressMarker)
	if err := os.WriteFile(marker, nil, 0644); err != nil {
		return nil, fmt.Errorf("unarchive marker: %w", err)
	}
	return func(extractErr error) {
		// Only a complete extraction clears the claim. Leaving it after a failure
		// is the point: it tells the next attempt this disk is ours to replace.
		if extractErr == nil {
			_ = os.Remove(marker)
		}
	}, nil
}

// An archive is a historical copy, not permission to overwrite a disk that a
// resumed guest may have written. Keep the lifecycle lock through extraction so
// a concurrent start cannot consume the local snapshot between check and write.
func runSandboxUnarchive(sandboxID, jailDir string, extract func() error) (keptLocal bool, err error) {
	unlock := lockSnapLifecycle(sandboxID)
	defer unlock()
	if err := recoverSnapshotRestoreTransaction(sandboxID, jailDir); err != nil {
		return false, fmt.Errorf("unarchive recovery: %w", err)
	}
	if snapshotSandboxRunning(sandboxID, jailDir) {
		return false, fmt.Errorf("unarchive refused: sandbox is running")
	}
	// A claim left behind by an earlier attempt means whatever is on disk is that
	// attempt's partial output, not guest data — the ENOSPC signature
	// ("tar: rootfs.ext4: Wrote only 3072 of 10240 bytes") leaves exactly that.
	// Those retries must still be able to finish, so re-extract over it. The
	// running check above already refused the one case where a guest could be
	// holding the disk open.
	resuming := false
	if _, merr := os.Lstat(filepath.Join(jailDir, unarchiveInProgressMarker)); merr == nil {
		resuming = true
	}
	if !resuming {
		if valid, _ := localStopSnapshotValid(jailDir); valid {
			return true, nil
		}
		// An incomplete pair is not proof that its disk is disposable. In particular,
		// do not turn unreadable stop metadata into silent rollback to an old archive.
		for _, name := range []string{"rootfs.ext4", "rootfs-resume-src.ext4"} {
			if _, err := os.Lstat(filepath.Join(jailDir, name)); !os.IsNotExist(err) {
				return false, fmt.Errorf("unarchive refused: local %s needs recovery; refusing to overwrite it", name)
			}
		}
	}
	done, err := beginUnarchiveExtraction(jailDir)
	if err != nil {
		return false, err
	}
	extractErr := extract()
	done(extractErr)
	return false, extractErr
}
