//go:build linux

package vold

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// journalCase is what a 6.8 guest kernel wrote to a pt-volfs mkfs image
// (10 GiB): base is block 0's first unit before, units the units whose bytes
// changed.
type journalCase struct {
	base  []byte
	units map[int64][]byte
}

// journalUnits loads the cases:
//
//	read    mount, read a file, wait out the journal commit
//	freeze  then a freeze and a thaw
//	touch, rename, chmod, label
//	        mount, read, then that change to the filesystem
//	error   mount, read, then stat a file whose inode checksum is bad: the
//	        ext4 error is recorded in the superblock, and nothing else
func journalUnits(t *testing.T) map[string]journalCase {
	t.Helper()
	f, err := os.Open("testdata/ext4-journal-units.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	z, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]struct {
		Base  string            `json:"base"`
		Units map[string]string `json:"units"`
	}
	if err := json.NewDecoder(z).Decode(&raw); err != nil {
		t.Fatal(err)
	}
	unit := func(v string) []byte {
		b, err := base64.StdEncoding.DecodeString(v)
		if err != nil || len(b) != UnitSize {
			t.Fatalf("a fixture unit is %d bytes, %v", len(b), err)
		}
		return b
	}
	out := map[string]journalCase{}
	for name, c := range raw {
		jc := journalCase{base: unit(c.Base), units: map[int64][]byte{}}
		for k, v := range c.Units {
			u, err := strconv.ParseInt(k, 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			jc.units[u] = unit(v)
		}
		out[name] = jc
	}
	return out
}

// bookkeepingOnly is onlyThawNoise's verdict on a case's units.
func (c journalCase) bookkeepingOnly() bool {
	units := withoutSuper(c.units)
	if sb, ok := c.units[0]; ok && !ext4SuperBookkeepingOnly(c.base, sb) {
		return false
	}
	return journalLogsOnlySuper(units, c.base)
}

// without unit 0: the superblock's home is never what decides.
func withoutSuper(units map[int64][]byte) map[int64][]byte {
	out := map[int64][]byte{}
	for u, b := range units {
		if u != 0 {
			out[u] = b
		}
	}
	return out
}

// A mount's bookkeeping (the journaled superblock the first file open
// writes) and a freeze's are not a change; every real change is, even one
// that so far only reached the journal (a rename, a chmod), and so is an
// error the guest's ext4 recorded in the superblock and nowhere else.
// Anything not exactly the kernel's own transaction is a change too.
func TestJournalLogsOnlySuperOnRealExt4(t *testing.T) {
	fx := journalUnits(t)
	for name, want := range map[string]bool{"read": true, "freeze": true, "touch": false, "rename": false, "chmod": false, "label": false, "error": false} {
		if got := fx[name].bookkeepingOnly(); got != want {
			t.Errorf("%s: bookkeeping only = %v, want %v", name, got, want)
		}
	}
	read := fx["read"]
	units := withoutSuper(read.units)
	if len(units) != 4 {
		t.Fatalf("the mount's journal write is %d units, want 4 (journal superblock, descriptor, copy, commit)", len(units))
	}
	var jsb int64
	for u, b := range units {
		if isJbd2Super(b) {
			jsb = u
		}
	}
	for u := range units {
		if u == jsb {
			continue
		}
		// One byte off anywhere but the journal superblock: not the kernel's
		// transaction any more.
		bad := maps.Clone(units)
		b := bytes.Clone(units[u])
		b[2048] ^= 1
		bad[u] = b
		if journalLogsOnlySuper(bad, read.base) {
			t.Errorf("unit %d changed by a byte still reads as bookkeeping", u)
		}
	}
	// Without its journal superblock nothing proves the rest is a journal.
	nojsb := maps.Clone(units)
	delete(nojsb, jsb)
	if journalLogsOnlySuper(nojsb, read.base) {
		t.Error("a transaction without its journal superblock reads as bookkeeping")
	}
	// A file write next to it is a change.
	plus := maps.Clone(units)
	plus[5000] = bytes.Repeat([]byte{'x'}, UnitSize)
	if journalLogsOnlySuper(plus, read.base) {
		t.Error("a file write beside the mount's bookkeeping reads as bookkeeping")
	}
	// The error state written in place, with no journal: a change.
	errSB := bytes.Clone(read.base)
	errSB[1024+0x3A] |= 0x2                              // s_state: EXT4_ERROR_FS
	binary.LittleEndian.PutUint32(errSB[1024+0x194:], 1) // s_error_count
	if ext4SuperBookkeepingOnly(read.base, errSB) {
		t.Error("a superblock recording an error reads as bookkeeping")
	}
	// Bookkeeping fields alone are not.
	bk := bytes.Clone(read.base)
	bk[1024+0x34]++ // s_mnt_count
	copy(bk[1024+0x88:], "/v")
	if !ext4SuperBookkeepingOnly(read.base, bk) {
		t.Error("a mount count and a last-mounted path read as a change")
	}
}

// bookkeepingMount is a mount whose guest froze and thawed on request, with
// its commit loop running at a 200 ms cadence, and base committed as its
// block 0 (the superblock as the volume holds it). Its submits are counted
// from there.
func bookkeepingMount(t *testing.T, base []byte) (*Mount, func() []CommitReq) {
	t.Helper()
	m, cp, _ := newFastMount(t, 4232*BlockSize, true) // the fixture's journal is at 4224 MiB
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	m.st.Policy.BackgroundMs = 200
	writeUnits(t, m, map[int64][]byte{0: base})
	if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	n0 := len(submits(cp))
	m.startLoop()
	return m, func() []CommitReq { return submits(cp)[n0:] }
}

func writeUnits(t *testing.T, m *Mount, units map[int64][]byte) {
	t.Helper()
	for u, b := range units {
		if err := m.writeAt(context.Background(), b, u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
}

func submits(cp *fastCP) []CommitReq {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	return append([]CommitReq(nil), cp.reqs...)
}

func awaitSubmit(news func() []CommitReq) []CommitReq {
	deadline := time.Now().Add(10 * time.Second)
	for len(news()) == 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	return news()
}

// A writable mount that only reads makes no commit: the cadence and the
// guest's FLUSH find nothing to save, and a detach closes at once. While the
// mount is open the bookkeeping stays in the overlay, and the first real
// write commits it along with itself; a close with nothing else drops it.
// An error the guest's ext4 recorded in the superblock is a change: it is
// committed, at the cadence or at the close.
func TestMountBookkeepingIsNotACommit(t *testing.T) {
	fx := journalUnits(t)
	read := fx["read"]

	for _, discard := range []bool{true, false} {
		t.Run(fmt.Sprintf("close discard=%v", discard), func(t *testing.T) {
			m, news := bookkeepingMount(t, read.base)
			writeUnits(t, m, read.units)
			m.signalGuestFlush() // the journal commit's FLUSH
			time.Sleep(time.Second)
			if n := len(news()); n != 0 {
				t.Fatalf("a mount that only read committed %d time(s)", n)
			}
			if !m.isClean() || !m.UnsavedSince().IsZero() {
				t.Fatalf("the mount's bookkeeping reads as unsaved (clean %v, since %v)", m.isClean(), m.UnsavedSince())
			}
			if discard {
				m.Hold(MaxHold) // commit=false
			}
			m.signalGuestFlush() // the guest unmount's writeback
			t0 := time.Now()
			if err := m.Close(context.Background(), CloseOpts{Discard: discard}); err != nil {
				t.Fatal(err)
			}
			if took := time.Since(t0); took > time.Second {
				t.Fatalf("the close took %s", took)
			}
			for deadline := time.Now().Add(5 * time.Second); !m.gone.Load() && time.Now().Before(deadline); {
				time.Sleep(20 * time.Millisecond)
			}
			if !m.gone.Load() {
				t.Fatal("the closed mount holding only bookkeeping never retired")
			}
			if n := len(news()); n != 0 {
				t.Fatalf("the close committed %d time(s)", n)
			}
		})
	}

	t.Run("a real write carries it", func(t *testing.T) {
		m, news := bookkeepingMount(t, read.base)
		writeUnits(t, m, read.units)
		m.signalGuestFlush()
		time.Sleep(time.Second)
		if n := len(news()); n != 0 {
			t.Fatalf("a mount that only read committed %d time(s)", n)
		}
		file := bytes.Repeat([]byte{'f'}, UnitSize)
		writeUnits(t, m, map[int64][]byte{5000: file})
		m.signalGuestFlush()
		reqs := awaitSubmit(news)
		if len(reqs) != 1 {
			t.Fatalf("%d commits after a real write, want 1", len(reqs))
		}
		// Block 0 (the superblock), 19 (the file) and 4224 (the journal).
		if got := reqs[0].Stats.DirtyBlocks; got != 3 {
			t.Fatalf("the commit holds %d blocks, want the write and the mount's bookkeeping (3)", got)
		}
		want := maps.Clone(read.units)
		want[5000] = file
		for u, w := range want {
			got := make([]byte, UnitSize)
			if err := m.readAt(context.Background(), got, u*UnitSize); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, w) {
				t.Fatalf("unit %d reads back changed after the commit", u)
			}
		}
	})

	errc := fx["error"]
	t.Run("an ext4 error is committed by the cadence", func(t *testing.T) {
		m, news := bookkeepingMount(t, errc.base)
		writeUnits(t, m, errc.units)
		m.signalGuestFlush()
		if n := len(awaitSubmit(news)); n != 1 {
			t.Fatalf("%d commits of the recorded error, want 1", n)
		}
	})
	t.Run("an ext4 error is committed by the close", func(t *testing.T) {
		m, news := bookkeepingMount(t, errc.base)
		m.Hold(MaxHold) // nothing commits while it is open
		writeUnits(t, m, errc.units)
		if m.isClean() {
			t.Fatal("the recorded error reads as clean")
		}
		m.Hold(0)
		if err := m.Close(context.Background(), CloseOpts{}); err != nil {
			t.Fatal(err)
		}
		if n := len(awaitSubmit(news)); n != 1 {
			t.Fatalf("%d commits of the recorded error at the close, want 1", n)
		}
	})
}

// The first real write after a long idle is as old as itself, not as the
// bookkeeping the last commit's thaw left in the active epoch. Prod
// 2026-11-04: a box idle since its last commit wrote 40 KiB (an hourly
// fstrim of /tmp) and vold.rpo_backpressure fired at once with "unsaved
// 25m19s", the age of that thaw, and "no commit error": none had been tried,
// because nothing but bookkeeping had been there to commit.
func TestFirstWriteAfterIdleBookkeepingIsNotOld(t *testing.T) {
	read := journalUnits(t)["read"]
	m, _, _ := newFastMount(t, 4232*BlockSize, true) // the fixture's journal is at 4224 MiB
	var alerts []string
	m.d.cfg.Alert = func(err error, tags map[string]string) { alerts = append(alerts, tags["where"]+": "+err.Error()) }
	writeUnits(t, m, map[int64][]byte{0: read.base})
	if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	m.st.Policy.RpoAlertS, m.st.Policy.BackpressureS, m.st.Policy.BackpressureBytes = 300, 900, 4<<30

	// The bookkeeping, written 25 minutes ago; the box has been idle since,
	// with the commit loop's RPO check looking every second.
	writeUnits(t, m, read.units)
	if !m.onlyThawNoise() {
		t.Fatal("the fixture's bookkeeping does not read as bookkeeping")
	}
	m.ls.Load().active.firstWrite.Store(time.Now().Add(-25 * time.Minute).UnixNano())
	m.rpoCheck(time.Now())

	// Then a real write.
	writeUnits(t, m, map[int64][]byte{1000: unitOf("a file")})
	m.rpoCheck(time.Now())
	if m.bp.Load() || len(alerts) != 0 {
		t.Fatalf("the first write after an idle 25 minutes reads as unsaved since %s: backpressure %v, alerts %q",
			m.UnsavedSince().Format(time.TimeOnly), m.bp.Load(), alerts)
	}
	if age := time.Since(m.UnsavedSince()); age > 5*time.Second {
		t.Fatalf("the write reads as unsaved for %s", age.Round(time.Second))
	}

	// Left unsaved past the limit, it is a breach, and the alert says no
	// commit was tried rather than that commits are slow.
	m.rpoCheck(time.Now().Add(20 * time.Minute))
	if !m.bp.Load() || len(alerts) != 2 {
		t.Fatalf("20 minutes unsaved: backpressure %v, alerts %q", m.bp.Load(), alerts)
	}
	if !strings.Contains(alerts[0], "no commit tried since the oldest unsaved write") {
		t.Fatalf("the alert does not name why: %s", alerts[0])
	}
	// Taken for a commit that has not landed: in flight, not "none tried".
	takeEpoch(t, m).cut = time.Now().Add(-90 * time.Second).UnixNano()
	if s := m.lastErrText(); !strings.Contains(s, "a commit is in flight (uploading for 1m30s)") {
		t.Fatalf("a commit in flight reads as %q", s)
	}
}

// The prod cycle (EU, 2026-11-04, host-agent ab21c79c4): a data volume
// written a little every 30-90 s under the default 60 s RPO. Each small
// write joined the bookkeeping the last commit's thaw left in the active
// epoch and read as unsaved since that thaw: vold.rpo_at_risk ("projected
// 57s, 57344 dirty bytes"), the backpressure, then the cadence commit taken
// crash-consistently ("unsaved for 3m10s, past the RPO's cut deadline of
// 15s"), and the next one frozen again five seconds later. With the commit
// loop looking at the bookkeeping, the write is as old as itself: the
// cadence freezes and saves it, with no alert, no brake and no cut.
func TestThawBookkeepingNeverCutsOrAlertsASmallWrite(t *testing.T) {
	fz := journalUnits(t)["freeze"]
	for _, idle := range []time.Duration{50 * time.Second, 3*time.Minute + 10*time.Second} {
		t.Run("idle "+idle.String(), func(t *testing.T) {
			m, cp, _ := newFastMount(t, 4232*BlockSize, true) // the fixture's journal is at 4224 MiB
			g := &fakeGuest{caps: []string{GuestCap}}
			m.d.setGuest(g)
			m.caps.Store(&g.caps)
			m.d.cfg.Journal = &replayStub{}
			hostDrainBps.Store(0)
			var mu sync.Mutex
			var alerts []string
			m.d.cfg.Alert = func(err error, tags map[string]string) {
				mu.Lock()
				alerts = append(alerts, tags["where"]+": "+err.Error())
				mu.Unlock()
			}
			writeUnits(t, m, map[int64][]byte{0: fz.base})
			if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
				t.Fatal(err)
			}
			n0 := len(submits(cp))
			m.st.Policy.RpoTargetS = 60
			m.st.Policy.BackgroundMs = 1000
			m.startLoop()

			// The last commit's thaw, idle ago; the box has written nothing since.
			writeUnits(t, m, fz.units)
			m.ls.Load().active.firstWrite.Store(time.Now().Add(-idle).UnixNano())
			time.Sleep(300 * time.Millisecond)

			// A small write (14 units, 57344 bytes), saved by the cadence a
			// second later; the RPO check looks ten times before that.
			small := map[int64][]byte{}
			for u := int64(5000); u < 5014; u++ {
				small[u] = bytes.Repeat([]byte{'w'}, UnitSize)
			}
			writeUnits(t, m, small)
			reqs := awaitSubmit(func() []CommitReq { return submits(cp)[n0:] })
			if len(reqs) != 1 {
				t.Fatalf("%d commits of the small write, want 1", len(reqs))
			}
			if reqs[0].Stats.CrashConsistent || m.rpoCuts.Load() != 0 {
				t.Errorf("the small write was saved crash-consistently past the RPO's cut deadline (%d cuts)", m.rpoCuts.Load())
			}
			if g.freezes != 1 {
				t.Errorf("%d freezes, want the cadence commit's one", g.freezes)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(alerts) != 0 {
				t.Fatalf("a write seconds old raised RPO alerts: %q", alerts)
			}
		})
	}
}

// A mount whose active epoch holds only the bookkeeping the last commit's
// thaw wrote reports no dirty bytes: no commit takes it (a commit asked for
// it answers noop), so reported, the mount read 4096 or 8192 unsaved bytes
// for good and anything waiting for 0 waited forever. A real write is still
// reported.
func TestThawBookkeepingReportsNoDirtyBytes(t *testing.T) {
	fz := journalUnits(t)["freeze"]
	m, _, _ := newFastMount(t, 4232*BlockSize, true) // the fixture's journal is at 4224 MiB
	cp := &stateCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	ctx := context.Background()
	writeUnits(t, m, map[int64][]byte{0: fz.base})
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	last := func() MountReport {
		t.Helper()
		if err := m.report(ctx); err != nil {
			t.Fatal(err)
		}
		cp.rmu.Lock()
		defer cp.rmu.Unlock()
		return cp.got[len(cp.got)-1]
	}

	writeUnits(t, m, fz.units) // the freeze and thaw
	if !m.onlyThawNoise() || !m.UnsavedSince().IsZero() {
		t.Fatal("the fixture's thaw does not read as bookkeeping")
	}
	if r := last(); r.State != "mounted" || r.DirtyBytes != 0 {
		t.Fatalf("a mount holding only the thaw's bookkeeping reports %s with %d dirty bytes, want mounted with 0", r.State, r.DirtyBytes)
	}
	// Every other surface (the heartbeat's volSave for a mount with an
	// RPO, a guest's vol.status, the daemon's mount list) reads Stats.
	if s := m.Stats(); s.DirtyBytes != 0 || s.NoiseBytes <= 0 || !s.Clean {
		t.Fatalf("stats of a mount holding only the thaw's bookkeeping: dirty %d noise %d clean %v, want 0, >0, true", s.DirtyBytes, s.NoiseBytes, s.Clean)
	}

	writeUnits(t, m, map[int64][]byte{1000: unitOf("a file")})
	if r := last(); r.State != "mounted" || r.DirtyBytes <= 0 {
		t.Fatalf("a real write reports %s with %d dirty bytes, want them counted", r.State, r.DirtyBytes)
	}
	if s := m.Stats(); s.DirtyBytes <= 0 || s.NoiseBytes != 0 {
		t.Fatalf("stats after a real write: dirty %d noise %d, want the write counted as dirty", s.DirtyBytes, s.NoiseBytes)
	}
}

// reloadMount is a daemon restart: the mount comes back from its directory.
func reloadMount(t *testing.T, m *Mount) *Mount {
	t.Helper()
	m.closeFiles()
	if err := writeFileDurable(filepath.Join(m.dir, "base.bin"), m.ls.Load().base.marshal()); err != nil {
		t.Fatal(err)
	}
	got, err := m.d.load(m.dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(got.closeFiles)
	return got
}

// setFirstWriteRecord is what a previous daemon left in state.json.
func setFirstWriteRecord(t *testing.T, m *Mount, id int, at int64) {
	t.Helper()
	m.stMu.Lock()
	defer m.stMu.Unlock()
	for i := range m.st.Epochs {
		if m.st.Epochs[i].E == id {
			m.st.Epochs[i].FirstWrite = at
		}
	}
	if err := m.saveStateLocked(); err != nil {
		t.Fatal(err)
	}
}

func firstWriteRecord(m *Mount, id int) int64 {
	for _, r := range m.snapshotState().Epochs {
		if r.E == id {
			return r.FirstWrite
		}
	}
	return -1
}

func newRpoRestartMount(t *testing.T) (*Mount, *[]string) {
	t.Helper()
	m, _, _ := newFastMount(t, 4232*BlockSize, true)
	alerts := &[]string{}
	m.d.cfg.Alert = func(err error, tags map[string]string) { *alerts = append(*alerts, tags["where"]) }
	writeUnits(t, m, map[int64][]byte{0: journalUnits(t)["read"].base})
	if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	m.st.Policy.RpoTargetS = 60
	m.rpoOn.Store(true)
	return m, alerts
}

// A restart does not date a real write by the thaw before it. Prod
// 2026-11-08: a box idle since its commit 56 s earlier wrote during a host
// roll; its epoch's record still held that commit's thaw (the look that moves
// the first write past it was memory only), so the new daemon's first look
// raised vold.rpo_at_risk, throttled it, and cut a commit without a freeze.
func TestRestartDoesNotDateARealWriteByTheThaw(t *testing.T) {
	read := journalUnits(t)["read"]
	m, alerts := newRpoRestartMount(t)
	writeUnits(t, m, read.units)
	if !m.onlyThawNoise() {
		t.Fatal("the fixture's bookkeeping does not read as bookkeeping")
	}
	a := m.ls.Load().active
	old := time.Now().Add(-56 * time.Second).UnixNano()
	a.firstWrite.Store(old)
	setFirstWriteRecord(t, m, a.id, old)
	m.rpoCheck(time.Now())
	deadline := time.Now().Add(5 * time.Second)
	for firstWriteRecord(m, a.id) != 0 {
		if time.Now().After(deadline) {
			t.Fatal("the epoch's record still dates its thaw noise")
		}
		time.Sleep(5 * time.Millisecond)
	}

	got := reloadMount(t, m)
	writeUnits(t, got, map[int64][]byte{1000: unitOf("a file")})
	got.rpoCheck(time.Now())
	if got.bp.Load() || len(*alerts) != 0 {
		t.Fatalf("reads as unsaved since %s: backpressure %v, alerts %q", got.UnsavedSince().Format(time.TimeOnly), got.bp.Load(), *alerts)
	}
	if age := time.Since(got.UnsavedSince()); age > 5*time.Second {
		t.Fatalf("the write reads as unsaved for %s", age.Round(time.Second))
	}
	settleFirstWriteRecord(got)
}

// settleFirstWriteRecord waits for the goroutine a write may have fired
// (noteWrite -> persistFirstWrite) to rewrite state.json in the mount's dir.
// Returning first raced t.TempDir's RemoveAll: "unlinkat .../m: directory not
// empty" (go-volfs-trixie, twice on #3440's head; 1 in 60 locally under -race
// -cpu=1). Once the record matches what that goroutine would write, a pending
// one writes nothing. If none was fired the record never matches, and nothing
// can race, so the wait ends without failing.
func settleFirstWriteRecord(m *Mount) {
	a := m.ls.Load().active
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		want := a.firstWrite.Load()
		if a.firstWriteNoise.Load() {
			want = 0
		}
		if firstWriteRecord(m, a.id) == want {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// With no record of the first write, the age is only an upper bound: the
// warning and the throttle count from the recovery, the breach from the last
// commit.
func TestRecoveredEpochOfUnknownAge(t *testing.T) {
	m, alerts := newRpoRestartMount(t)
	m.rpoOn.Store(false) // nothing on the record
	writeUnits(t, m, map[int64][]byte{1000: unitOf("a file")})
	m.stMu.Lock()
	m.st.LastCommitAt = time.Now().Add(-50 * time.Second)
	m.stMu.Unlock()
	if err := m.saveState(); err != nil {
		t.Fatal(err)
	}
	got := reloadMount(t, m)
	now := time.Now()
	got.rpoCheck(now)
	if got.bp.Load() || len(*alerts) != 0 {
		t.Fatalf("idle 50 s, unknown age: backpressure %v, alerts %q", got.bp.Load(), *alerts)
	}
	// No commit since the recovery: it counts from there, and is judged.
	got.rpoCheck(now.Add(46 * time.Second))
	if !got.bp.Load() || len(*alerts) == 0 || (*alerts)[0] != "vold.rpo_at_risk" {
		t.Fatalf("46 s after the recovery: backpressure %v, alerts %q", got.bp.Load(), *alerts)
	}
}

func TestRecoveredEpochOfUnknownAgeKeepsTheBreach(t *testing.T) {
	m, alerts := newRpoRestartMount(t)
	m.rpoOn.Store(false)
	writeUnits(t, m, map[int64][]byte{1000: unitOf("a file")})
	m.stMu.Lock()
	m.st.LastCommitAt = time.Now().Add(-2 * time.Minute)
	m.stMu.Unlock()
	if err := m.saveState(); err != nil {
		t.Fatal(err)
	}
	got := reloadMount(t, m)
	got.rpoCheck(time.Now())
	if got.bp.Load() || len(*alerts) != 1 || (*alerts)[0] != "vold.rpo_breach" {
		t.Fatalf("backpressure %v, alerts %q; want the breach alone", got.bp.Load(), *alerts)
	}
}

// A frozen epoch whose first write is on record keeps its full age across a
// restart, with an active epoch of unknown age beside it.
func TestRecoveredFrozenEpochKeepsItsAge(t *testing.T) {
	m, alerts := newRpoRestartMount(t)
	writeUnits(t, m, map[int64][]byte{1000: unitOf("a file")})
	old := time.Now().Add(-56 * time.Second).UnixNano()
	m.ls.Load().active.firstWrite.Store(old)
	takeEpoch(t, m)
	m.rpoOn.Store(false)
	writeUnits(t, m, map[int64][]byte{2000: unitOf("another")})
	got := reloadMount(t, m)
	got.rpoCheck(time.Now())
	if age := time.Since(got.UnsavedSince()); age < 55*time.Second {
		t.Fatalf("the frozen epoch reads as unsaved for %s", age.Round(time.Second))
	}
	if !got.bp.Load() || len(*alerts) != 1 || (*alerts)[0] != "vold.rpo_at_risk" {
		t.Fatalf("backpressure %v, alerts %q; want the at-risk alert and the throttle", got.bp.Load(), *alerts)
	}
}
