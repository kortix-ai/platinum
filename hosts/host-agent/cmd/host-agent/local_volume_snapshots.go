package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const localVolumeCommandTimeout = 20 * time.Minute
const localVolumeCommandOutputLimit = 1 << 20

type boundedLocalVolumeOutput struct {
	buf       []byte
	truncated bool
}

func (w *boundedLocalVolumeOutput) Write(p []byte) (int, error) {
	remaining := localVolumeCommandOutputLimit - len(w.buf)
	if remaining > 0 {
		keep := len(p)
		if keep > remaining {
			keep = remaining
		}
		w.buf = append(w.buf, p[:keep]...)
	}
	if len(p) > remaining {
		w.truncated = true
	}
	return len(p), nil
}

func (w *boundedLocalVolumeOutput) Bytes() []byte {
	if !w.truncated {
		return w.buf
	}
	return append(w.buf, []byte("\n[output truncated by Platinum]\n")...)
}

func runBoundedLocalVolumeCommand(name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), localVolumeCommandTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = sharedVolumeProcessEnv()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 5 * time.Second
	output := &boundedLocalVolumeOutput{}
	cmd.Stdout = output
	cmd.Stderr = output
	err := cmd.Run()
	out := output.Bytes()
	if ctx.Err() != nil {
		return out, fmt.Errorf("%s exceeded %s: %w", name, localVolumeCommandTimeout, ctx.Err())
	}
	return out, err
}

func localVolumeBackingPath(volumeID, supplied string) (string, error) {
	// One derivation, shared with attach, detach and create — see
	// localVolumeBackingFile in volumes.go for why it is only one.
	expected, err := localVolumeBackingFile(volumeID)
	if err != nil {
		return "", err
	}
	if supplied == "" || filepath.Clean(supplied) != expected {
		return "", fmt.Errorf("local volume backing path does not match stable volume identity")
	}
	info, err := os.Lstat(expected)
	if err != nil {
		return "", fmt.Errorf("local volume backing is unavailable: %w", err)
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("local volume backing must be a regular file")
	}
	return expected, nil
}

// Destructive deletion accepts only the stable host-local path derived from
// the volume id. A missing file is idempotent; every other file type fails
// closed before os.Remove is reached.
func localVolumeDeletePath(volumeID, supplied string) (string, error) {
	expected, err := localVolumeBackingFile(volumeID)
	if err != nil {
		return "", err
	}
	if supplied == "" || filepath.Clean(supplied) != expected {
		return "", fmt.Errorf("local volume backing path does not match stable volume identity")
	}
	info, err := os.Lstat(expected)
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("local volume backing must be a regular file")
	}
	return expected, nil
}

func localVolumeSnapshotPath(volumeID, snapshotID string) (string, error) {
	if err := validateSharedID("volume_id", volumeID); err != nil {
		return "", err
	}
	if err := validateSharedID("snapshot_id", snapshotID); err != nil {
		return "", err
	}
	if !strings.HasPrefix(snapshotID, "vsnap_") {
		return "", fmt.Errorf("snapshot_id must use the vsnap_ prefix")
	}
	return filepath.Join(dataRoot, "volume-snapshots", volumeID, snapshotID, "volume.ext4"), nil
}

// The DB state is the first fence; this is the host-authoritative backstop for
// a stale row or an attach command already in flight. A snapshot is refused if
// any process still has the backing inode open.
func assertLocalVolumeOffline(path string) error {
	proc, err := os.ReadDir("/proc")
	if err != nil {
		return fmt.Errorf("cannot prove local volume is offline: %w", err)
	}
	for _, process := range proc {
		if !process.IsDir() || process.Name() == "self" || process.Name() == "thread-self" {
			continue
		}
		fds, err := os.ReadDir(filepath.Join("/proc", process.Name(), "fd"))
		if err != nil {
			continue
		}
		for _, fd := range fds {
			target, err := os.Readlink(filepath.Join("/proc", process.Name(), "fd", fd.Name()))
			if err == nil && strings.TrimSuffix(target, " (deleted)") == path {
				return fmt.Errorf("local volume is still open by a host process")
			}
		}
	}
	return nil
}

func verifyOfflineExt4(path string) error {
	out, err := runBoundedLocalVolumeCommand("e2fsck", "-fn", path)
	if err != nil {
		const max = 512
		message := strings.TrimSpace(string(out))
		if len(message) > max {
			message = message[:max]
		}
		return fmt.Errorf("offline ext4 verification failed: %w: %s", err, message)
	}
	return nil
}

func fsyncFileAndParent(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	d, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func reflinkLocalVolume(source, destination string) error {
	partial := destination + ".partial"
	_ = os.Remove(partial)
	if out, err := runBoundedLocalVolumeCommand("cp", "--reflink=always", "--sparse=always", "--preserve=mode,timestamps", "--", source, partial); err != nil {
		_ = os.Remove(partial)
		return fmt.Errorf("reflink capture failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	if err := fsyncFileAndParent(partial); err != nil {
		_ = os.Remove(partial)
		return fmt.Errorf("sync captured volume: %w", err)
	}
	if err := os.Rename(partial, destination); err != nil {
		_ = os.Remove(partial)
		return fmt.Errorf("publish captured volume: %w", err)
	}
	return fsyncFileAndParent(destination)
}

func createLocalVolumeSnapshot(volumeID, snapshotID, suppliedBacking string) (int64, error) {
	unlock := lockLocalVolumeOperation(volumeID)
	defer unlock()
	backing, err := localVolumeBackingPath(volumeID, suppliedBacking)
	if err != nil {
		return 0, err
	}
	snapshot, err := localVolumeSnapshotPath(volumeID, snapshotID)
	if err != nil {
		return 0, err
	}
	if info, err := os.Stat(snapshot); err == nil {
		if err := verifyOfflineExt4(snapshot); err != nil {
			return 0, err
		}
		return info.Size(), nil
	}
	if err := assertLocalVolumeOffline(backing); err != nil {
		return 0, err
	}
	if err := fsyncFileAndParent(backing); err != nil {
		return 0, fmt.Errorf("sync local volume before capture: %w", err)
	}
	if err := verifyOfflineExt4(backing); err != nil {
		return 0, err
	}
	if err := os.MkdirAll(filepath.Dir(snapshot), 0700); err != nil {
		return 0, err
	}
	if err := reflinkLocalVolume(backing, snapshot); err != nil {
		return 0, err
	}
	if err := verifyOfflineExt4(snapshot); err != nil {
		return 0, err
	}
	info, err := os.Stat(snapshot)
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

func restoreLocalVolumeSnapshot(volumeID, snapshotID, suppliedBacking string) error {
	unlock := lockLocalVolumeOperation(volumeID)
	defer unlock()
	backing, err := localVolumeBackingPath(volumeID, suppliedBacking)
	if err != nil {
		return err
	}
	snapshot, err := localVolumeSnapshotPath(volumeID, snapshotID)
	if err != nil {
		return err
	}
	if err := assertLocalVolumeOffline(backing); err != nil {
		return err
	}
	if info, err := os.Lstat(snapshot); err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("local volume snapshot is unavailable")
	}
	if err := verifyOfflineExt4(snapshot); err != nil {
		return err
	}
	return reflinkLocalVolume(snapshot, backing)
}

func deleteLocalVolumeSnapshot(volumeID, snapshotID string) error {
	unlock := lockLocalVolumeOperation(volumeID)
	defer unlock()
	snapshot, err := localVolumeSnapshotPath(volumeID, snapshotID)
	if err != nil {
		return err
	}
	dir := filepath.Dir(snapshot)
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	parent, err := os.Open(filepath.Dir(dir))
	if err != nil {
		return err
	}
	defer parent.Close()
	return parent.Sync()
}
