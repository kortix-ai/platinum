//go:build linux

package vold

import (
	"context"
	"encoding/binary"
	"strings"
	"sync"
	"testing"
	"time"
)

// ext4ReportCP records each report of the image's unhandled ext4 features;
// fail answers the first reports with these errors, gate holds the next one.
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

func (c *ext4ReportCP) reset(fail ...error) {
	c.emu.Lock()
	c.got, c.fail = nil, fail
	c.emu.Unlock()
}

// waitReports waits for n reports (they go in the background), then a moment
// more so one that should not come has had its chance.
func (c *ext4ReportCP) waitReports(t *testing.T, n int) []string {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); len(c.reports()) < n && time.Now().Before(deadline); {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	return c.reports()
}

// ext4Unit is unit 0 with an ext4 superblock at 1024 carrying the given
// incompat bits on top of filetype and extent.
func ext4Unit(incompat uint32) []byte {
	u := make([]byte, UnitSize)
	sb := u[1024:]
	binary.LittleEndian.PutUint16(sb[0x38:], 0xEF53)
	binary.LittleEndian.PutUint32(sb[0x5C:], 0x4)
	binary.LittleEndian.PutUint32(sb[0x60:], 0x2|0x40|incompat)
	return u
}

const encryptBit, inlineBit = 0x10000, 0x8000

func ext4ReportMount(t *testing.T) (*Mount, *ext4ReportCP) {
	t.Helper()
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	cp := &ext4ReportCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	return m, cp
}

func commitWith(t *testing.T, m *Mount, p []byte, off int64) {
	t.Helper()
	if err := m.writeAt(context.Background(), p, off); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
}

// The first landed commit after a mount opens reports the set even when it
// is empty (an earlier mount's report then stops showing); later commits
// report only a change, read only when block 0 changed.
func TestExt4FeaturesAreReportedFirstAndOnChange(t *testing.T) {
	m, cp := ext4ReportMount(t)
	commitWith(t, m, ext4Unit(0), 0)
	if got := cp.waitReports(t, 1); len(got) != 1 || got[0] != "" {
		t.Fatalf("first: %q, want one of none", got)
	}
	commitWith(t, m, ext4Unit(0), 0)                    // the same superblock again
	commitWith(t, m, []byte("elsewhere"), 3*BlockSize)  // block 0 untouched
	commitWith(t, m, ext4Unit(encryptBit|inlineBit), 0) // the guest's tune2fs
	if got := cp.waitReports(t, 2); len(got) != 2 || got[1] != "inline_data,encrypt" {
		t.Fatalf("reports %q, want [none, inline_data,encrypt]", got)
	}
}

// A failed report is sent again after the next landed commit, even one that
// leaves block 0 alone; a change made while a report is in flight is sent
// once it returns; a route an older control plane lacks (404) or does not
// let the host use (403) is asked a bounded number of times, then again only
// after a long backoff.
func TestAnExt4ReportIsNeverDroppedAndAnOldControlPlaneIsLeftAlone(t *testing.T) {
	m, cp := ext4ReportMount(t)
	cp.reset(statusErr(503))
	commitWith(t, m, ext4Unit(encryptBit), 0)
	if got := cp.waitReports(t, 1); len(got) != 1 {
		t.Fatalf("reports %q, want the one that failed", got)
	}
	commitWith(t, m, []byte("elsewhere"), 3*BlockSize)
	if got := cp.waitReports(t, 2); len(got) != 2 || got[1] != "encrypt" {
		t.Fatalf("reports %q, want the failed one sent again", got)
	}

	// A change while a report is held in flight.
	cp.reset()
	gate := make(chan struct{})
	cp.emu.Lock()
	cp.gate = gate
	cp.emu.Unlock()
	commitWith(t, m, ext4Unit(inlineBit), 0)
	for deadline := time.Now().Add(3 * time.Second); len(cp.reports()) < 1 && time.Now().Before(deadline); {
		time.Sleep(5 * time.Millisecond)
	}
	commitWith(t, m, ext4Unit(0), 0)
	close(gate)
	if got := cp.waitReports(t, 2); len(got) != 2 || got[0] != "inline_data" || got[1] != "" {
		t.Fatalf("reports %q, want [inline_data, none]", got)
	}

	for _, st := range []int{404, 403} {
		m, cp := ext4ReportMount(t)
		cp.reset(statusErr(st), statusErr(st), statusErr(st), statusErr(st), statusErr(st))
		for i := 0; i < 6; i++ {
			commitWith(t, m, []byte("elsewhere"), int64(1+i%2)*BlockSize)
			if i == 0 {
				commitWith(t, m, ext4Unit(encryptBit), 0)
			}
		}
		if got := cp.waitReports(t, ext4Unsupported); len(got) != ext4Unsupported {
			t.Fatalf("%d: asked %d times, want %d", st, len(got), ext4Unsupported)
		}
		// Asked again after the backoff (an upgraded control plane, a host row
		// fixed since); a remount, a new Mount, starts afresh anyway.
		prev := ext4RetryAfter.Swap(0)
		commitWith(t, m, []byte("later"), 2*BlockSize)
		ext4RetryAfter.Store(prev)
		if got := cp.waitReports(t, ext4Unsupported+1); len(got) != ext4Unsupported+1 || got[ext4Unsupported] != "encrypt" {
			t.Fatalf("%d: after the backoff %q, want one more report of encrypt", st, got)
		}
	}
}

// A control plane without the interface is never asked, and nothing reads.
func TestExt4FeaturesNeedTheControlPlaneInterface(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	commitWith(t, m, ext4Unit(encryptBit), 0)
	if m.ext4.want.Load() != nil {
		t.Fatal("read the superblock for a control plane that takes no report")
	}
}
