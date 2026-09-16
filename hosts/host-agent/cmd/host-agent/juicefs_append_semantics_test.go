package main

import (
	"os"
	"strings"
	"testing"
)

// Two sandboxes appending to one file on a Shared Volume silently lose 24-38%
// of their writes and tear lines at the byte level. Nothing on this host can
// make that atomic — the append offset is derived from a client's cached
// i_size, and virtio-fs carries an explicit-offset write rather than an append,
// so two guests collide even on ONE host whose own shells are clean 400/400.
//
// What a host CAN do is not make it worse. Both of the caches below widen the
// window in which a writer is using a length nobody else has seen:
//
//	--writeback  (virtiofsd) negotiates FUSE_WRITEBACK_CACHE, which moves the
//	             guest onto the buffered write path and lets dirty pages sit
//	             against an offset chosen even earlier than today.
//	--allow-mmap lets a shared file be mapped under cache={never,metadata},
//	             which is only sound when the filesystem has exclusive access
//	             to the directory — the one thing a Shared Volume never has.
//
// Neither is present today. This test exists so that "make the volume faster"
// cannot quietly reach for either one, because the resulting corruption is
// invisible: every write still returns success and guest_fs_errors stays 0.
func TestJuiceFSTransportNeverEnablesAWriteCacheOverAShare(t *testing.T) {
	snapshotLaunchState(t)
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	cmd := launchSharedVolumeVirtiofsdWithScope("sbx_1", 1, 512, "/jail/jfs.sock", "/attachment/export", "pt-jfs-virtiofs.scope")
	if err := setSharedVolumeVirtiofsdCacheNever(cmd); err != nil {
		t.Fatal(err)
	}
	argv := strings.Join(cmd.Args, "\x00")
	for _, banned := range []string{"--writeback", "--allow-mmap", "writeback_cache"} {
		if strings.Contains(argv, banned) {
			t.Fatalf("JuiceFS virtiofsd argv gained %q, which widens the lost-append window: %q", banned, cmd.Args)
		}
	}
	cache := ""
	for i := 0; i+1 < len(cmd.Args); i++ {
		if cmd.Args[i] == "--cache" {
			cache = cmd.Args[i+1]
			break
		}
	}
	if cache != "never" {
		t.Fatalf("JuiceFS virtiofsd cache=%q want never; args=%q", cache, cmd.Args)
	}
}

// The attachment transport must keep going through the one constructor the test
// above covers. A second, hand-rolled exec.Command for virtiofsd would inherit
// none of it.
func TestJuiceFSTransportIsBuiltByTheAuditedConstructor(t *testing.T) {
	body := funcBody(t, srcOf(t, "juicefs_volumes.go"), "func startJuiceFSVirtiofsd(")
	if !strings.Contains(body, "launchSharedVolumeVirtiofsdWithScope(") {
		t.Fatal("startJuiceFSVirtiofsd must build its argv through launchSharedVolumeVirtiofsdWithScope")
	}
	if !strings.Contains(body, "setSharedVolumeVirtiofsdCacheNever(cmd)") {
		t.Fatal("startJuiceFSVirtiofsd must force cache=never before the daemon starts")
	}
	if strings.Contains(body, "exec.Command(") {
		t.Fatal("startJuiceFSVirtiofsd must not spawn virtiofsd directly; the audited constructor owns the argv")
	}
}

// The host JuiceFS client is the other end of the same problem. `--writeback`
// there spools writes to local disk before the metadata service ever sees the
// new length, so a second host appends against a length that is not merely
// stale but not yet committed anywhere. The repo has never set it; this keeps
// it that way, and keeps the attribute caches visible rather than incidental.
func TestHostJuiceFSMountNeverEnablesClientWriteback(t *testing.T) {
	const script = "../../../../infra/scripts/juicefs-mount.sh"
	b, err := os.ReadFile(script)
	if err != nil {
		t.Fatalf("read %s: %v", script, err)
	}
	src := string(b)
	for _, banned := range []string{"--writeback", "writeback_cache", "--upload-delay"} {
		if strings.Contains(src, banned) {
			t.Fatalf("the host JuiceFS mount gained %q: a cross-host writer would then append against a length no other client can observe", banned)
		}
	}
	// These are load-bearing for how stale a concurrent writer's length may be.
	// They do not make an append atomic and must never be described as if they
	// did, but a silent change to them changes the size of the loss.
	for _, required := range []string{"--attr-cache", "--entry-cache", "--dir-entry-cache", "--open-cache 0"} {
		if !strings.Contains(src, required) {
			t.Fatalf("the host JuiceFS mount no longer states %q explicitly", required)
		}
	}
}
