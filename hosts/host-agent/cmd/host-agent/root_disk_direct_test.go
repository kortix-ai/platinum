package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// withRootDiskDirect sets the flag state and the alignment the "filesystem"
// reports for every file, and puts both back after the test.
func withRootDiskDirect(t *testing.T, state int32, align uint32) {
	t.Helper()
	prevState, prevAlign := rootDiskDirect.Load(), rootDiskDIOAlign
	t.Cleanup(func() { rootDiskDirect.Store(prevState); rootDiskDIOAlign = prevAlign })
	rootDiskDirect.Store(state)
	rootDiskDIOAlign = func(string) uint32 { return align }
}

// rootDiskFile makes a jail with a regular rootfs.ext4 and returns its path.
func rootDiskFile(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "rootfs.ext4")
	if err := os.WriteFile(p, make([]byte, 4096), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

// The heartbeat's field switches the mode; a CP that does not send it leaves
// it as it was.
func TestRootDiskDirectHeartbeatField(t *testing.T) {
	withRootDiskDirect(t, rootDiskDirectUnknown, 512)
	on, off := true, false
	noteRootDiskDirect(nil)
	if rootDiskDirect.Load() != rootDiskDirectUnknown {
		t.Fatal("a beat without the field decided the mode")
	}
	noteRootDiskDirect(&on)
	if rootDiskDirect.Load() != rootDiskDirectOn {
		t.Fatal("rootDiskDirect=true did not switch direct I/O on")
	}
	noteRootDiskDirect(nil)
	if rootDiskDirect.Load() != rootDiskDirectOn {
		t.Fatal("a beat without the field switched direct I/O off")
	}
	noteRootDiskDirect(&off)
	if rootDiskDirect.Load() != rootDiskDirectOff {
		t.Fatal("rootDiskDirect=false did not switch direct I/O off")
	}
}

// A cold boot's root disk spec: the historical one, plus direct=on only when
// the flag is on and the file takes O_DIRECT at 512 bytes.
func TestRootDiskSpec(t *testing.T) {
	p := rootDiskFile(t)
	base := fmt.Sprintf("path=%s,readonly=off,image_type=raw,num_queues=2,queue_size=256", p)
	for _, tc := range []struct {
		name  string
		state int32
		align uint32
		want  string
	}{
		{"on, 512-byte alignment", rootDiskDirectOn, 512, base + ",direct=on"},
		{"on, 4-byte memory alignment", rootDiskDirectOn, 4, base + ",direct=on"},
		{"on, 4 KiB alignment (a 4Kn device)", rootDiskDirectOn, 4096, base},
		{"on, no O_DIRECT", rootDiskDirectOn, 0, base},
		{"off", rootDiskDirectOff, 512, base},
		{"before the first heartbeat", rootDiskDirectUnknown, 512, base},
	} {
		t.Run(tc.name, func(t *testing.T) {
			withRootDiskDirect(t, tc.state, tc.align)
			if got := rootDiskSpec(p, 2); got != tc.want {
				t.Errorf("rootDiskSpec = %q, want %q", got, tc.want)
			}
		})
	}
}

// The real alignment probe answers 0 for a file that is not there, so a
// missing root disk never gets direct=on.
func TestRootDiskDIOAlignMissingFile(t *testing.T) {
	if a := rootDiskDIOAlign(filepath.Join(t.TempDir(), "nope", "rootfs.ext4")); a != 0 {
		t.Fatalf("alignment of a missing file = %d, want 0", a)
	}
}

// snapConfigWith is a CH config.json with the root disk at path (direct as
// given), an attached volume's block node (direct=on) and the module disk.
func snapConfigWith(t *testing.T, rootPath string, rootDirect bool) []byte {
	t.Helper()
	c := map[string]any{
		"memory": map[string]any{"size": 1073741824, "shared": true},
		"disks": []any{
			map[string]any{"path": rootPath, "readonly": false, "direct": rootDirect, "num_queues": 1, "queue_size": 256, "vhost_user": false, "id": "_disk0"},
			map[string]any{"path": filepath.Join(filepath.Dir(rootPath), "vol", "m1.g1"), "readonly": false, "direct": true, "num_queues": 1, "queue_size": 256, "vhost_user": false, "id": "vol-m1-g1", "serial": "pvabc-1"},
			map[string]any{"path": "/var/platinum/data/templates/_kernel/kmod.sqfs", "readonly": true, "direct": false, "num_queues": 1, "vhost_user": false, "serial": guestKmodSerial},
		},
		"net": []any{map[string]any{"tap": "pt-tap-1", "mac": "02:42:00:00:00:01"}},
	}
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func disksOf(t *testing.T, b []byte) []map[string]any {
	t.Helper()
	var c map[string]any
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	var out []map[string]any
	for _, d := range c["disks"].([]any) {
		out = append(out, d.(map[string]any))
	}
	return out
}

// Both restore rewrites (a clone or template restore, a stop-snap resume) set
// the root disk file's direct field to what the flag says now, both ways
// round, and never touch a volume's block node or the module disk.
func TestRootDiskDirectSnapConfigRewrites(t *testing.T) {
	for _, tc := range []struct {
		name       string
		state      int32
		align      uint32
		snapDirect bool
		want       bool
	}{
		{"on: a buffered capture restores direct", rootDiskDirectOn, 512, false, true},
		{"on: a direct capture stays direct", rootDiskDirectOn, 512, true, true},
		{"off: a capture taken while on restores buffered", rootDiskDirectOff, 512, true, false},
		{"off: a buffered capture stays buffered", rootDiskDirectOff, 512, false, false},
		{"on, 4 KiB alignment: a direct capture restores buffered", rootDiskDirectOn, 4096, true, false},
		{"before the first heartbeat: a direct capture is left as is", rootDiskDirectUnknown, 512, true, true},
		{"before the first heartbeat: a buffered capture is left as is", rootDiskDirectUnknown, 512, false, false},
		{"before the first heartbeat, 4 KiB alignment: a direct capture restores buffered", rootDiskDirectUnknown, 4096, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			withRootDiskDirect(t, tc.state, tc.align)
			root := rootDiskFile(t)
			check := func(how string, b []byte) {
				t.Helper()
				d := disksOf(t, b)
				if got := d[0]["direct"]; got != tc.want {
					t.Errorf("%s: root disk direct = %v, want %v", how, got, tc.want)
				}
				if d[1]["direct"] != true {
					t.Errorf("%s: the volume's block node lost direct=on: %v", how, d[1]["direct"])
				}
				if d[2]["direct"] != false {
					t.Errorf("%s: the module disk's direct changed: %v", how, d[2]["direct"])
				}
			}

			out, err := patchSnapshotConfig(snapConfigWith(t, "/template/rootfs.ext4", tc.snapDirect), "02:42:00:00:00:01", "02:42:00:00:09:09", "pt-tap-9", root, "/x/vsock.sock", vmRateLimits{})
			if err != nil {
				t.Fatal(err)
			}
			check("clone restore (patchSnapshotConfig)", out)

			cfg := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(cfg, snapConfigWith(t, root, tc.snapDirect), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := rewriteSnapConfigForRestore(cfg, vmRateLimits{}); err != nil {
				t.Fatal(err)
			}
			b, err := os.ReadFile(cfg)
			if err != nil {
				t.Fatal(err)
			}
			check("resume (rewriteSnapConfigForRestore)", b)
		})
	}
}

// A root that is a volume (its block node first, already direct=on) and a
// root disk path that is not there are left exactly as the config has them,
// whatever the flag says.
func TestRootDiskDirectLeavesOtherRoots(t *testing.T) {
	for _, state := range []int32{rootDiskDirectOn, rootDiskDirectOff} {
		withRootDiskDirect(t, state, 512)
		dir := t.TempDir()
		volRoot := filepath.Join(dir, "vol", "root.g1")
		if err := os.MkdirAll(filepath.Dir(volRoot), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(volRoot, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			path   string
			direct bool
		}{
			{volRoot, true},
			{filepath.Join(dir, "gone", "rootfs.ext4"), true},
			{filepath.Join(dir, "gone", "rootfs.ext4"), false},
		} {
			c := map[string]any{"disks": []any{map[string]any{"path": tc.path, "direct": tc.direct}}}
			if applyRootDiskDirectToSnapConfig(c) {
				t.Errorf("state %d: %s (direct=%v) was changed", state, tc.path, tc.direct)
			}
			if got := c["disks"].([]any)[0].(map[string]any)["direct"]; got != tc.direct {
				t.Errorf("state %d: %s direct = %v, want %v", state, tc.path, got, tc.direct)
			}
		}
	}
}

// startVM builds the root disk FILE's spec through rootDiskSpec; a root
// volume keeps volDiskSpec (direct=on already), and the heartbeat hands the
// field to noteRootDiskDirect.
func TestRootDiskDirectWiring(t *testing.T) {
	main := srcOf(t, "main.go")
	if !strings.Contains(main, "diskArgs = []string{volDiskSpec(rootDev, blkQueues)}\n\t} else {") ||
		!strings.Contains(main, "diskArgs = []string{rootDiskSpec(overlayPath, blkQueues)}") {
		t.Error("startVM must build a root volume's spec with volDiskSpec and only the root disk file's with rootDiskSpec(overlayPath, blkQueues)")
	}
	if !strings.Contains(funcBody(t, srcOf(t, "pause.go"), "func pauseAndSave("), `bufferRootDiskInSnapshot(filepath.Join(snapDir, "config.json"))`) {
		t.Error("a stop snapshot must store its root disk buffered (bufferRootDiskInSnapshot)")
	}
	if !strings.Contains(srcOf(t, "snapshot.go"), `bufferRootDiskInSnapshot(filepath.Join(snapDir, "config.json"))`) {
		t.Error("a template capture must store its root disk buffered (bufferRootDiskInSnapshot)")
	}
	if !strings.Contains(main, "noteRootDiskDirect(resp.RootDiskDirect)") || !strings.Contains(main, "`json:\"rootDiskDirect\"`") {
		t.Error("the heartbeat must hand rootDiskDirect to noteRootDiskDirect")
	}
}

// A capture stores its root disk buffered, with the file's mode kept; a
// volume first, or a config already buffered, is left byte for byte.
func TestBufferRootDiskInSnapshot(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "config.json")
	root := filepath.Join(dir, "rootfs.ext4")

	if err := os.WriteFile(cfg, snapConfigWith(t, root, true), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(cfg, 0o640); err != nil {
		t.Fatal(err)
	}
	if err := bufferRootDiskInSnapshot(cfg); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(cfg)
	if err != nil {
		t.Fatal(err)
	}
	d := disksOf(t, b)
	if d[0]["direct"] != false || d[1]["direct"] != true {
		t.Errorf("after the capture: root direct %v (want false), volume direct %v (want true)", d[0]["direct"], d[1]["direct"])
	}
	if fi, _ := os.Stat(cfg); fi.Mode().Perm() != 0o640 {
		t.Errorf("config mode %v, want 0640", fi.Mode().Perm())
	}

	for _, c := range [][]byte{
		snapConfigWith(t, root, false),
		[]byte(`{"disks":[{"path":"` + filepath.Join(dir, "vol", "root.g1") + `","direct":true}]}`),
	} {
		if err := os.WriteFile(cfg, c, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := bufferRootDiskInSnapshot(cfg); err != nil {
			t.Fatal(err)
		}
		if b, _ := os.ReadFile(cfg); string(b) != string(c) {
			t.Errorf("rewrote a config it had no reason to touch:\n%s\nwas\n%s", b, c)
		}
	}
	if err := bufferRootDiskInSnapshot(filepath.Join(dir, "missing.json")); err == nil {
		t.Error("a missing config must be an error")
	}
}
