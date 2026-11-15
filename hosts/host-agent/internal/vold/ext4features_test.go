//go:build linux

package vold

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// ext4ReportCP records each report of the image's unhandled ext4 features;
// fail answers the first reports with an error, gate holds the first one.
type ext4ReportCP struct {
	fastCP
	emu  sync.Mutex
	got  []string
	fail []error
	gate chan struct{}
}

func (c *ext4ReportCP) Ext4Features(_ context.Context, _ string, features []string) error {
	c.emu.Lock()
	gate := c.gate
	c.gate = nil
	c.got = append(c.got, strings.Join(features, ","))
	var err error
	if len(c.fail) > 0 {
		err, c.fail = c.fail[0], c.fail[1:]
	}
	c.emu.Unlock()
	if gate != nil {
		<-gate
	}
	return err
}

func (c *ext4ReportCP) reports() []string {
	c.emu.Lock()
	defer c.emu.Unlock()
	return append([]string(nil), c.got...)
}

// waitReports waits for n reports (they go in the background), then a moment
// more so a report that should not come has had its chance.
func (c *ext4ReportCP) waitReports(t *testing.T, n int) []string {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); len(c.reports()) < n && time.Now().Before(deadline); {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	return c.reports()
}

// scratchIO serves pt-volfs a replay's scratch, as the host agent's journal
// replayer does.
type scratchIO struct {
	ctx context.Context
	sc  *Scratch
}

func (s scratchIO) ReadAt(p []byte, off int64) (int, error) {
	if err := s.sc.ReadAt(s.ctx, p, off); err != nil {
		return 0, err
	}
	return len(p), nil
}
func (s scratchIO) WriteAt(p []byte, off int64) (int, error) {
	return len(p), s.sc.WriteAt(s.ctx, p, off)
}
func (s scratchIO) Size() int64 { return s.sc.Size() }

// helperReplay is the host agent's journal replay (cmd/host-agent volJournal):
// a real pt-volfs, every error returned.
type helperReplay struct {
	helper string
	runs   int
}

func (r *helperReplay) Replay(ctx context.Context, into *Scratch, _ string) error {
	r.runs++
	fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: r.helper, ReplayJournal: true, CPUSeconds: 60}, scratchIO{ctx, into})
	if err != nil {
		return err
	}
	return fs.Close()
}

const ext4TestImage = 16 * BlockSize

// ext4Mount is a mount holding a real ext4 image mke2fs made with the given
// -O features (a guest's tune2fs leaves the same words), its journal replayed
// by a real pt-volfs. Needs PT_VOLFS_TEST_HELPER=<built pt-volfs> and mke2fs.
func ext4Mount(t *testing.T, features string) (*Mount, *ext4ReportCP, *helperReplay, []byte) {
	t.Helper()
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	img := filepath.Join(t.TempDir(), "img")
	args := []string{"-q", "-F", "-t", "ext4", "-b", "4096"}
	if features != "" {
		args = append(args, "-O", features)
	}
	cmd := exec.Command("mke2fs", append(args, img, "16384k")...)
	cmd.Env = append(os.Environ(), "MKE2FS_CONFIG=/nonexistent")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mke2fs -O %s: %v %s", features, err, out)
	}
	raw, err := os.ReadFile(img)
	if err != nil {
		t.Fatal(err)
	}
	m, _, _ := newFastMount(t, ext4TestImage, false)
	cp := &ext4ReportCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	rp := &helperReplay{helper: helper}
	m.d.cfg.Journal = rp
	ctx := context.Background()
	zero := make([]byte, UnitSize)
	for off := 0; off < len(raw); off += UnitSize {
		if u := raw[off : off+UnitSize]; !bytes.Equal(u, zero) {
			if err := m.writeAt(ctx, u, int64(off)); err != nil {
				t.Fatal(err)
			}
		}
	}
	return m, cp, rp, raw[:UnitSize]
}

// An existing volume whose guest turned on a feature the host does not
// handle is saved like any other, and a stop can always flush it: a frozen
// commit lands, a crash-consistent one (a VM already down at stop, a crash
// cut, the no-freeze fallback) has its journal replayed by pt-volfs and
// lands, and the commit after it lands too. The control plane is told the
// set once, on the first commit, and again only when it changes.
func TestAnExistingVolumeWithAnUnhandledExt4FeatureIsAlwaysSaved(t *testing.T) {
	ctx := context.Background()
	for _, name := range []string{"fast_commit", "inline_data", "encrypt", "casefold"} {
		t.Run(name, func(t *testing.T) {
			m, cp, rp, sb := ext4Mount(t, name)
			if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
				t.Fatalf("a frozen commit: %v", err)
			}
			if got := cp.waitReports(t, 1); len(got) != 1 || got[0] != name {
				t.Fatalf("reports %q, want [%s]", got, name)
			}
			// The superblock rewritten as it is (the guest's kernel does so at
			// every mount and freeze): read again, the same set, no report.
			if err := m.writeAt(ctx, sb, 0); err != nil {
				t.Fatal(err)
			}
			e, err := m.switchEpochAs(true, false)
			if err != nil || e == nil {
				t.Fatalf("crash epoch: %v %v", e, err)
			}
			if _, err := m.commitEpoch(ctx, e); err != nil {
				t.Fatalf("a crash-consistent commit: %v", err)
			}
			if rp.runs != 1 {
				t.Fatalf("the journal replay ran %d times, want 1", rp.runs)
			}
			if err := m.writeAt(ctx, sb, 0); err != nil {
				t.Fatal(err)
			}
			if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
				t.Fatalf("the commit after the crash-consistent one: %v", err)
			}
			if !m.isClean() {
				t.Fatal("the mount still holds unsaved epochs")
			}
			if got := cp.waitReports(t, 1); len(got) != 1 {
				t.Fatalf("reports %q, want only the first", got)
			}
		})
	}
}

// The first commit after a mount opens reports the set even when it is
// empty, so a fix made while the volume was not mounted reaches the volume's
// health; later ones report only a change.
func TestTheFirstCommitReportsTheSetEvenWhenEmpty(t *testing.T) {
	ctx := context.Background()
	m, cp, _, sb := ext4Mount(t, "")
	for i := 0; i < 2; i++ {
		if err := m.writeAt(ctx, sb, 0); err != nil {
			t.Fatal(err)
		}
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
			t.Fatal(err)
		}
	}
	if got := cp.waitReports(t, 1); len(got) != 1 || got[0] != "" {
		t.Fatalf("reports %q, want one of none", got)
	}
}

// A failed report is sent again by the next commit, even one that leaves
// block 0 alone; a change made while a report is in flight is sent once it
// returns; a control plane without the route (404) is not asked again.
func TestAnExt4ReportIsNeverDropped(t *testing.T) {
	ctx := context.Background()
	m, cp, _, sb := ext4Mount(t, "encrypt")
	commit := func(write func()) {
		t.Helper()
		write()
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
			t.Fatal(err)
		}
	}
	elsewhere := func() {
		if err := m.writeAt(ctx, []byte("not the superblock"), ext4TestImage-UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	cp.fail = []error{statusErr(503)}
	commit(func() {})
	if got := cp.waitReports(t, 1); len(got) != 1 {
		t.Fatalf("reports %q, want the one that failed", got)
	}
	commit(elsewhere)
	if got := cp.waitReports(t, 2); len(got) != 2 || got[1] != "encrypt" {
		t.Fatalf("reports %q, want the failed one sent again", got)
	}

	// The guest turns it off while a report of it is held in flight.
	cp.gate = make(chan struct{})
	off := append([]byte(nil), sb...)
	off[1024+0x60+2] &^= 0x01 // incompat 0x10000: encrypt
	cp.emu.Lock()
	cp.got = nil
	cp.emu.Unlock()
	m.ext4Sent.Store(nil) // as after a remount: the next commit reports
	gate := cp.gate
	commit(func() {
		if err := m.writeAt(ctx, sb, 0); err != nil {
			t.Fatal(err)
		}
	})
	for deadline := time.Now().Add(3 * time.Second); len(cp.reports()) < 1 && time.Now().Before(deadline); {
		time.Sleep(5 * time.Millisecond)
	}
	commit(func() {
		if err := m.writeAt(ctx, off, 0); err != nil {
			t.Fatal(err)
		}
	})
	close(gate)
	if got := cp.waitReports(t, 2); len(got) != 2 || got[0] != "encrypt" || got[1] != "" {
		t.Fatalf("reports %q, want [encrypt, none]", got)
	}

	// An older control plane without the route.
	cp.emu.Lock()
	cp.got, cp.fail = nil, []error{statusErr(404)}
	cp.emu.Unlock()
	m.ext4Sent.Store(nil)
	commit(elsewhere)
	commit(elsewhere)
	if got := cp.waitReports(t, 1); len(got) != 1 {
		t.Fatalf("reports %q, want one (404 counts as taken)", got)
	}
}
