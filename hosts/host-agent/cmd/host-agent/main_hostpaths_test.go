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
	"testing"
)

func TestMain(m *testing.M) {
	// /proc/self is a file-backed directory: no component of this can be
	// created, as root or otherwise.
	cellS3HostSecretPath = "/proc/self/cell-s3-host-secret-must-be-redirected-in-tests"
	// Keep every mutable JuiceFS state inventory equally hostile by default.
	// Individual tests that need one must redirect it to t.TempDir(), which
	// makes an empty inventory distinguishable from an unreadable one without
	// ever consulting a real host's recovery/checkpoint receipts.
	const denied = "/proc/self/juicefs-state-must-be-redirected-in-tests"
	juicefsAttachmentRoot = denied + "/attachments"
	juicefsOperationStateRoot = denied + "/operations"
	juicefsVolumeStateRoot = denied + "/volumes"
	juicefsCheckpointQuiesceStateRoot = denied + "/checkpoint-quiesce"
	juicefsRuntimeCheckpointStateRoot = denied + "/runtime-checkpoints"
	juicefsQuotaRecoveryStateRoot = denied + "/quota-recovery"
	juicefsRootRecoveryStateRoot = denied + "/root-recovery"
	juicefsRootRecoveryIncidentStateRoot = denied + "/root-recovery-incidents"
	juicefsGitQuotaRecoveryStateRoot = denied + "/git-quota-recovery"
	juicefsGitWriterManifestRoot = denied + "/git-root-writers"
	juicefsSandboxDeletionStateRoot = denied + "/sandbox-deletions"
	os.Exit(m.Run())
}
