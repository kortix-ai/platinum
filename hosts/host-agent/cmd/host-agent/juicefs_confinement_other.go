//go:build !linux

package main

import "errors"

// This backend is intentionally Linux-host-only. A non-Linux build must not
// silently fall back to a path walk with weaker race guarantees.
// Keep the descriptor shape available to the platform-neutral Git command
// helpers so non-Linux builds fail closed at the confinement entry point rather
// than failing to compile. No non-Linux implementation ever sets or uses it.
type juicefsConfinedExport struct{ fd int }

func (e *juicefsConfinedExport) Close() {}

func juicefsGitWorktreeEntryTooLarge(int, string, int64) (bool, error) {
	return false, errors.New("JuiceFS Git workspace confinement requires Linux openat2")
}

func openJuiceFSConfinedExport(juicefsConfig, juicefsAttachmentMeta) (*juicefsConfinedExport, error) {
	return nil, errors.New("JuiceFS attachment confinement requires Linux openat2")
}
func bindJuiceFSConfinedExport(*juicefsConfinedExport, string, bool) error {
	return errors.New("JuiceFS attachment confinement requires Linux openat2")
}
func unmountJuiceFSExport(string) error {
	return errors.New("JuiceFS attachment confinement requires Linux openat2")
}
func remountJuiceFSExportReadOnly(string, bool) error {
	return errors.New("JuiceFS attachment checkpoint barrier requires Linux")
}
func juicefsExportReadOnly(string) (bool, error) {
	return false, errors.New("JuiceFS attachment checkpoint barrier requires Linux")
}
func ensureJuiceFSGitWorkspace(juicefsConfig, string, string, string) (*juicefsConfinedExport, error) {
	return nil, errors.New("JuiceFS Git workspace confinement requires Linux openat2")
}
func openJuiceFSGitWorkspace(juicefsConfig, string, string, string) (*juicefsConfinedExport, error) {
	return nil, errors.New("JuiceFS Git workspace confinement requires Linux openat2")
}
func juicefsPurgeGitWorkspace(juicefsConfig, string, string, string, string) error {
	return errors.New("JuiceFS Git workspace confinement requires Linux openat2")
}
func juicefsGitProjectDeletePreflight(juicefsConfig, string, string) error {
	return errors.New("JuiceFS Git project cleanup confinement requires Linux openat2")
}
func juicefsRmrSkipTrashRelative(juicefsConfig, []string) error {
	return errors.New("JuiceFS cleanup confinement requires Linux openat2")
}
func juicefsCanonicalVolumeAbsent(juicefsConfig, string, string) (bool, error) {
	return false, errors.New("JuiceFS volume confinement requires Linux openat2")
}
func juicefsConfinedRelativeAbsent(juicefsConfig, []string) (bool, error) {
	return false, errors.New("JuiceFS path confinement requires Linux openat2")
}
func juicefsVolumeHasWorkspaceMarker(juicefsConfig, string, string) (bool, error) {
	return false, errors.New("JuiceFS workspace deletion fence requires Linux openat2")
}
func juicefsWriteRWAttachmentMarker(juicefsConfig, string, juicefsAttachmentMeta) error {
	return errors.New("JuiceFS cross-host attachment fence requires Linux openat2")
}
func juicefsRemoveRWAttachmentMarker(juicefsConfig, string, string, string) error {
	return errors.New("JuiceFS cross-host attachment fence requires Linux openat2")
}
func juicefsVolumeHasRWAttachmentMarker(juicefsConfig, string, string, string, bool) (bool, error) {
	return false, errors.New("JuiceFS cross-host attachment fence requires Linux openat2")
}
func juicefsObjectStoreHealthProbe(juicefsConfig) error {
	return errors.New("JuiceFS object health probe requires Linux descriptor confinement")
}
