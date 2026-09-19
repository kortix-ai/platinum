package main

import (
	"fmt"
	"os"
	"path/filepath"
)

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
	return false, extract()
}
