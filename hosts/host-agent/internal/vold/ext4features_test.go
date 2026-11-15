//go:build linux

package vold

import (
	"context"
	"encoding/binary"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// ext4ReportCP records each report of the image's unread ext4 features.
type ext4ReportCP struct {
	fastCP
	emu sync.Mutex
	got []string
}

func (c *ext4ReportCP) Ext4Features(_ context.Context, _ string, features []string) error {
	c.emu.Lock()
	defer c.emu.Unlock()
	c.got = append(c.got, strings.Join(features, ","))
	return nil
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
	time.Sleep(50 * time.Millisecond)
	return c.reports()
}

// ext4Super is unit 0 with an ext4 superblock at 1024 carrying the given
// compat and incompat feature bits (on top of has_journal, filetype, extent).
func ext4Super(compat, incompat uint32) []byte {
	u := make([]byte, UnitSize)
	sb := u[1024:]
	binary.LittleEndian.PutUint16(sb[0x38:], 0xEF53)
	binary.LittleEndian.PutUint32(sb[0x5C:], 0x4|compat)
	binary.LittleEndian.PutUint32(sb[0x60:], 0x2|0x40|incompat)
	return u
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

// volfsRefusalReplay is the host agent's replay up to the helper: the
// refusal pt-volfs's start makes is returned; past it (no helper here) the
// replay finds nothing to do.
type volfsRefusalReplay struct{}

func (volfsRefusalReplay) Replay(ctx context.Context, into *Scratch, _ string) error {
	fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: "/nonexistent/pt-volfs", ReplayJournal: true}, scratchIO{ctx, into})
	if errors.Is(err, volimg.ErrUnsupportedExt4) {
		return err
	}
	if err == nil {
		return fs.Close()
	}
	return nil
}

var ext4Unread = map[string][2]uint32{ // compat, incompat
	"fast_commit": {0x400, 0},
	"inline_data": {0, 0x8000},
	"encrypt":     {0, 0x10000},
	"casefold":    {0, 0x20000},
}

// An existing volume whose guest turned on a feature the host does not read
// is still saved: a commit of a frozen epoch lands for each of the four, and
// so does a crash-consistent one for all but fast_commit, whose replay is
// refused by name. Each commit that reads a changed superblock tells the
// control plane what it carries, once, and that it carries none once the
// guest turned it off; a commit that leaves block 0 alone reads nothing.
func TestAnExistingVolumeWithAnUnreadExt4FeatureIsStillSaved(t *testing.T) {
	ctx := context.Background()
	for name, bits := range ext4Unread {
		t.Run(name, func(t *testing.T) {
			m, _, _ := newFastMount(t, 4*BlockSize, false)
			cp := &ext4ReportCP{fastCP: *newFastCP()}
			m.d.cfg.CP = cp
			m.d.cfg.Journal = volfsRefusalReplay{}
			if err := m.writeAt(ctx, ext4Super(bits[0], bits[1]), 0); err != nil {
				t.Fatal(err)
			}
			if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
				t.Fatalf("a frozen commit of an image carrying %s: %v", name, err)
			}
			if got := cp.waitReports(t, 1); len(got) != 1 || got[0] != name {
				t.Fatalf("reports %q, want [%s]", got, name)
			}

			// A crash-consistent epoch replays the journal.
			if err := m.writeAt(ctx, []byte("written without a freeze"), 2*BlockSize); err != nil {
				t.Fatal(err)
			}
			e, err := m.switchEpochAs(true, false)
			if err != nil || e == nil {
				t.Fatalf("crash epoch: %v %v", e, err)
			}
			_, err = m.commitEpoch(ctx, e)
			if name == "fast_commit" {
				if !errors.Is(err, volimg.ErrUnsupportedExt4) || !strings.Contains(err.Error(), "tune2fs -O ^fast_commit") {
					t.Fatalf("crash commit of a fast_commit image: %v, want the replay's refusal naming what to do", err)
				}
			} else if err != nil {
				t.Fatalf("crash commit of an image carrying %s: %v", name, err)
			}
			if got := cp.waitReports(t, 1); len(got) != 1 {
				t.Fatalf("block 0 untouched, reports %q, want the one from before", got)
			}
			if name == "fast_commit" {
				return
			}

			// Turned off again.
			if err := m.writeAt(ctx, ext4Super(0, 0), 0); err != nil {
				t.Fatal(err)
			}
			if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
				t.Fatal(err)
			}
			if got := cp.waitReports(t, 2); len(got) != 2 || got[1] != "" {
				t.Fatalf("reports %q, want [%s, none]", got, name)
			}
		})
	}
}

// A volume without them reports nothing, and a control plane that takes no
// report is never asked.
func TestAVolumeWithoutUnreadExt4FeaturesReportsNothing(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	cp := &ext4ReportCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	for i := 0; i < 2; i++ {
		if err := m.writeAt(ctx, ext4Super(0, 0), 0); err != nil {
			t.Fatal(err)
		}
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
			t.Fatal(err)
		}
	}
	if got := cp.waitReports(t, 0); len(got) != 0 {
		t.Fatalf("reports %q, want none", got)
	}
}
