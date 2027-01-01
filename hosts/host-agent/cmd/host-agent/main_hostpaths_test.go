package main

// Tests must not depend on writing to real host paths.
//
// This exists because CI found what my machine could not. Deriving cell
// credentials put a filesystem dependency into every test that mints one —
// cellS3HostSecret() writes /var/platinum/cell-s3-host-secret. Running the suite
// as root in a container that path is creatable, so every test passed. As CI's
// unprivileged user it errored, mintCellS3Identity returned a nil identity, and
// the tests discarding that error with `_` dereferenced it. The failure surfaced
// as a nil-pointer panic in TestGatewayScopesTheKeyThatReachesTheProvider, which
// is nowhere near the cause.
//
// A test that passes because the process happens to be root is not a passing
// test. So before any test runs, the default is pointed somewhere that cannot
// be created under any uid: a test which forgets to redirect it now fails HERE,
// loudly and locally, instead of in CI as a panic in an unrelated file.
//
// Redirect it per-test the way resetCellS3 does — a temp file — rather than
// reaching for the real path.

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMain(m *testing.M) {
	// The fake Cloud Hypervisor vsock muxer of ch_nofile_linux_test.go.
	if fakeMuxerChild() {
		return
	}
	// The daemon holding its lock in vol_daemon_lock_test.go.
	if volLockChild() {
		return
	}
	// Every e2fsprogs run over a guest's filesystem re-runs this binary
	// (guestfs_jail.go): the test binary must be the jail too.
	if len(os.Args) > 1 && os.Args[1] == guestFSJailSubcommand {
		runGuestFSJailChild()
		return
	}
	// A build VM runs this binary too (build_vm_guest.go).
	if len(os.Args) > 1 && os.Args[1] == buildVMSubcommand {
		runBuildVMGuest()
		return
	}
	// /proc/self is a file-backed directory: no component of this can be
	// created, as root or otherwise.
	cellS3HostSecretPath = "/proc/self/cell-s3-host-secret-must-be-redirected-in-tests"
	// The build caches (build_cache.go): a rootful build's TMPDIR under the
	// data root, pt-builder's home, and the shared dirs the prune deletes. A
	// test that builds a rootful argv or prunes redirects them (withBuildCacheDirs);
	// one that forgets gets an error (a rootful argv) or nothing to remove (a
	// prune), never real host dirs made or deleted.
	rootfulBuildCacheBase = func() string { return "/proc/self/build-cache-must-be-redirected-in-tests" }
	rootlessHome = "/proc/self/pt-builder-home-must-be-redirected-in-tests"
	buildStoreMounts = "/proc/self/build-stores-must-be-redirected-in-tests"
	ownStoreConf = os.DevNull // there, as on a host that is set up
	legacyRootfulBuildCaches = func() []string { return []string{"/proc/self/legacy-build-cache-must-be-redirected-in-tests"} }
	// The process list, with the hypervisors of the machine in it (fake_ch_test.go).
	procs, err := os.MkdirTemp("", "own-procs-")
	if err != nil {
		panic(err)
	}
	ownProcs, chProcRoot = procs, procs
	// No podman to ask about a base image (build_step_scope.go).
	inspectBase = func([]string, string) bool { return true }
	key, err := os.MkdirTemp("", "build-step-key-")
	if err != nil {
		panic(err)
	}
	stepScopeKeyFile = func() string { return filepath.Join(key, "host/key") }
	code := m.Run()
	_ = os.RemoveAll(key)
	_ = os.RemoveAll(procs)
	os.Exit(code)
}
