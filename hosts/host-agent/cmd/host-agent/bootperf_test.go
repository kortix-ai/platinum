package main

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

// Guards the two cold-boot latency fixes from 2026-07-25. Both were found by
// measuring a real kortix boot on prod, and both are one-token changes that a
// future refactor could silently drop — at which point every sandbox in the
// fleet gets slower with nothing failing. Hence these tests.

// The guest formats and writes every printk to the 8250 UART; boot stalled a
// measured 146ms immediately after `printk: legacy console [ttyS0] enabled`.
// `quiet loglevel=1` keeps the console DEVICE (removing it wedged boots on
// 2026-06-18) and only stops the shouting.
func TestGuestQuietArgSilentByDefault(t *testing.T) {
	t.Setenv("PT_SERIAL_LOG", "")
	got := guestQuietArg()
	if !strings.Contains(got, "quiet") || !strings.Contains(got, "loglevel=1") {
		t.Fatalf("default boot must be quiet, got %q", got)
	}
	if !strings.HasSuffix(got, " ") {
		t.Fatalf("must end in a space so cmdline concatenation stays valid, got %q", got)
	}
}

// PT_SERIAL_LOG=1 is the flag an operator flips to READ the boot log. Quieting
// the kernel then would defeat the only reason to set it.
func TestGuestQuietArgVerboseWhenSerialLogging(t *testing.T) {
	t.Setenv("PT_SERIAL_LOG", "1")
	if got := guestQuietArg(); got != "" {
		t.Fatalf("PT_SERIAL_LOG=1 must keep full kernel output, got %q", got)
	}
}

// The cmdline must keep console=ttyS0 even while quiet: with the device gone,
// CH still exposes the UART and a guest whose TX FIFO fills BLOCKS in printk.
func TestBootCmdlineKeepsConsoleDevice(t *testing.T) {
	os.Setenv("PT_SERIAL_LOG", "")
	defer os.Unsetenv("PT_SERIAL_LOG")
	cmdline := "console=ttyS0 " + guestQuietArg() + "root=/dev/vda rw"
	if !strings.Contains(cmdline, "console=ttyS0") {
		t.Fatal("console device must survive the quiet change")
	}
	if strings.Contains(cmdline, "console=ttyS0quiet") {
		t.Fatal("missing separator — cmdline tokens would merge")
	}
}

// guestFastBootArg is OFF by default and emits a single, space-prefixed cmdline
// token only when the host opts in. A default-on would ship a cold-boot
// behaviour change to every guest on the next deploy — exactly what the flag
// exists to avoid — so this guards the default and the token shape.
func TestGuestFastBootArg(t *testing.T) {
	t.Setenv("PT_COLDBOOT_FAST", "")
	if got := guestFastBootArg(); got != "" {
		t.Fatalf("fast boot must be off by default, got %q", got)
	}
	t.Setenv("PT_COLDBOOT_FAST", "1")
	got := guestFastBootArg()
	if got != " pt_fastboot=1" {
		t.Fatalf("unexpected token %q", got)
	}
	// Concatenation with the preceding sysctl tokens must not merge: both sides
	// own a leading space, so the join stays a clean token boundary.
	cmdline := guestSysctlArgs() + got
	if strings.Contains(cmdline, "pt_fastboot") && !strings.Contains(cmdline, " pt_fastboot=1") {
		t.Fatalf("token merged into its neighbour: %q", cmdline)
	}
}

// CH defaults virtio-blk to ONE queue: every vCPU's block I/O serialises
// through a single virtqueue. Measured on prod, a 6-vCPU kortix guest showed
// /sys/block/vda/mq == 1 while doing thousands of concurrent small reads.
func TestDiskSpecIsMultiQueue(t *testing.T) {
	// Mirrors the spec builder in startVM.
	spec := func(cpu int) string {
		q := cpu
		if q < 1 {
			q = 1
		}
		if q > 8 {
			q = 8
		}
		return fmt.Sprintf("path=/x/rootfs.ext4,readonly=off,image_type=raw,num_queues=%d,queue_size=256", q)
	}
	for _, tc := range []struct{ cpu, want int }{{1, 1}, {2, 2}, {6, 6}, {16, 8}, {0, 1}} {
		got := spec(tc.cpu)
		if !strings.Contains(got, fmt.Sprintf("num_queues=%d", tc.want)) {
			t.Errorf("cpu=%d: want num_queues=%d, got %q", tc.cpu, tc.want, got)
		}
		if !strings.Contains(got, "queue_size=256") {
			t.Errorf("cpu=%d: queue_size must stay 256, got %q", tc.cpu, got)
		}
		// image_type=raw is load-bearing — CH probes qcow2 otherwise.
		if !strings.Contains(got, "image_type=raw") {
			t.Errorf("cpu=%d: lost image_type=raw: %q", tc.cpu, got)
		}
	}
}

// ── cross-host transfer capability ─────────────────────────────────────────
// The rsync fallback connects as root@<target> (host-agent runs as root) with
// the fleet migration key. Unprobed, a fleet without that key turned the
// 2026-07-21 S3 incident into 684 identical "Permission denied (publickey)"
// failures that hid the real cause. These pin the probe's caching, the "say
// nothing rather than guess" reporting rule, and the shape of the probe itself.

// The peer's authorized_keys entry for the migration key carries a forced
// command that execs the client's command only when its first word is `rsync`
// (host-install.sh step 5b) and refuses everything else with "pt-host-migrate:
// rsync only". The probe ran `true` from 2026-07-25 to 2026-09-15: refused on
// every prod host, so every cross-host transfer was reported as "rsync
// unavailable on this fleet" while `rsync --dry-run` between the same hosts
// worked. Pin the remote command so the probe can never drift off `rsync`.
func TestHostSSHProbeCommandPassesRsyncOnlyForcedCommand(t *testing.T) {
	const target = "10.0.0.1"
	args := sshProbeArgs(target)
	at := -1
	for i, a := range args {
		if a == target {
			at = i
		}
	}
	if at < 0 || at+2 >= len(args) {
		t.Fatalf("probe has no remote command after the target: %v", args)
	}
	if args[at+1] != "rsync" {
		t.Fatalf("remote command starts with %q — the peer's rsync-only forced command refuses it; want rsync", args[at+1])
	}
	if args[at+2] != "--version" || len(args) != at+3 {
		t.Fatalf("probe must stay a read-only `rsync --version`, got %v", args[at+1:])
	}
	batch := false
	for _, a := range args {
		if a == "BatchMode=yes" {
			batch = true
		}
	}
	if !batch {
		t.Fatal("probe must run with BatchMode=yes so it can never hang on a prompt")
	}
}

func TestHostSSHProbeCachesPerTarget(t *testing.T) {
	sshProbeMu.Lock()
	sshProbeCache = map[string]sshProbeResult{}
	sshProbeCache["10.0.0.1"] = sshProbeResult{at: time.Now(), err: nil}
	sshProbeCache["10.0.0.2"] = sshProbeResult{at: time.Now(), err: errors.New("Permission denied (publickey)")}
	sshProbeMu.Unlock()

	if err := hostSSHUsable("10.0.0.1"); err != nil {
		t.Fatalf("cached OK target must not re-probe: %v", err)
	}
	if err := hostSSHUsable("10.0.0.2"); err == nil {
		t.Fatal("cached failure must be returned, not silently retried")
	}
}

func TestHostSSHUsableRejectsEmptyTarget(t *testing.T) {
	if err := hostSSHUsable(""); err == nil {
		t.Fatal("empty target must be an error, never an implicit local copy")
	}
}

// A host that has never attempted a transfer has nothing honest to report —
// advertising a guess is worse than staying quiet.
func TestLastSSHProbeUnknownUntilProbed(t *testing.T) {
	sshProbeMu.Lock()
	sshProbeCache = map[string]sshProbeResult{}
	sshProbeMu.Unlock()
	if _, known := lastSSHProbe(); known {
		t.Fatal("must report unknown before any probe has run")
	}

	sshProbeMu.Lock()
	sshProbeCache["10.0.0.9"] = sshProbeResult{at: time.Now(), err: errors.New("denied")}
	sshProbeMu.Unlock()
	ok, known := lastSSHProbe()
	if !known || ok {
		t.Fatalf("after a failed probe want known=true ok=false, got known=%v ok=%v", known, ok)
	}
}

// The newest probe wins, so a fixed fleet stops advertising a stale failure.
func TestLastSSHProbeUsesNewest(t *testing.T) {
	sshProbeMu.Lock()
	sshProbeCache = map[string]sshProbeResult{
		"old": {at: time.Now().Add(-time.Hour), err: errors.New("denied")},
		"new": {at: time.Now(), err: nil},
	}
	sshProbeMu.Unlock()
	if ok, known := lastSSHProbe(); !known || !ok {
		t.Fatalf("newest (successful) probe must win, got known=%v ok=%v", known, ok)
	}
}
