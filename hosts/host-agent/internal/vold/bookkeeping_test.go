//go:build linux

package vold

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"strconv"
	"testing"
	"time"
)

// journalUnits loads what a 6.8 guest kernel wrote to a pt-volfs mkfs image
// (10 GiB), as the units whose bytes changed, per case:
//
//	read    mount, read a file, wait out the journal commit
//	freeze  then a freeze and a thaw (unit 0 is the superblock)
//	touch, rename, chmod, label
//	        mount, read, then that change to the filesystem
func journalUnits(t *testing.T) map[string]map[int64][]byte {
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
	var raw map[string]map[string]string
	if err := json.NewDecoder(z).Decode(&raw); err != nil {
		t.Fatal(err)
	}
	out := map[string]map[int64][]byte{}
	for name, units := range raw {
		out[name] = map[int64][]byte{}
		for k, v := range units {
			u, err := strconv.ParseInt(k, 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			b, err := base64.StdEncoding.DecodeString(v)
			if err != nil || len(b) != UnitSize {
				t.Fatalf("unit %s of %s: %d bytes, %v", k, name, len(b), err)
			}
			out[name][u] = b
		}
	}
	return out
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
// that so far only reached the journal (a rename, a chmod). Anything not
// exactly the kernel's own transaction is a change too.
func TestJournalLogsOnlySuperOnRealExt4(t *testing.T) {
	fx := journalUnits(t)
	for name, want := range map[string]bool{"read": true, "freeze": true, "touch": false, "rename": false, "chmod": false, "label": false} {
		if got := journalLogsOnlySuper(withoutSuper(fx[name])); got != want {
			t.Errorf("%s: bookkeeping only = %v, want %v", name, got, want)
		}
	}
	read := withoutSuper(fx["read"])
	if len(read) != 4 {
		t.Fatalf("the mount's journal write is %d units, want 4 (journal superblock, descriptor, copy, commit)", len(read))
	}
	var jsb int64
	for u, b := range read {
		if isJbd2Super(b) {
			jsb = u
		}
	}
	for u := range read {
		if u == jsb {
			continue
		}
		// One byte off anywhere but the journal superblock: not the kernel's
		// transaction any more.
		bad := map[int64][]byte{}
		for v, b := range read {
			bad[v] = b
		}
		b := bytes.Clone(read[u])
		b[2048] ^= 1
		bad[u] = b
		if journalLogsOnlySuper(bad) {
			t.Errorf("unit %d changed by a byte still reads as bookkeeping", u)
		}
	}
	// Without its journal superblock nothing proves the rest is a journal.
	nojsb := withoutSuper(fx["read"])
	delete(nojsb, jsb)
	if journalLogsOnlySuper(nojsb) {
		t.Error("a transaction without its journal superblock reads as bookkeeping")
	}
	// A file write next to it is a change.
	plus := withoutSuper(fx["read"])
	plus[5000] = bytes.Repeat([]byte{'x'}, UnitSize)
	if journalLogsOnlySuper(plus) {
		t.Error("a file write beside the mount's bookkeeping reads as bookkeeping")
	}
}

// bookkeepingMount is a mount whose guest froze and thawed on request, with
// its commit loop running at a 200 ms cadence.
func bookkeepingMount(t *testing.T) (*Mount, *fastCP) {
	t.Helper()
	m, cp, _ := newFastMount(t, 4232*BlockSize, true) // the fixture's journal is at 4224 MiB
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	m.st.Policy.BackgroundMs = 200
	m.startLoop()
	return m, cp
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

// A writable mount that only reads makes no commit: the cadence and the
// guest's FLUSH find nothing to save, and a detach that commits nothing
// closes at once. The bookkeeping stays in the overlay: the first real write
// commits it along with itself, so nothing the guest wrote is dropped.
func TestMountBookkeepingIsNotACommit(t *testing.T) {
	fx := journalUnits(t)
	mount := fx["read"]
	mount[0] = fx["freeze"][0] // the superblock the mount rewrites

	t.Run("detach without a commit", func(t *testing.T) {
		m, cp := bookkeepingMount(t)
		writeUnits(t, m, mount)
		m.signalGuestFlush() // the journal commit's FLUSH
		time.Sleep(time.Second)
		if n := len(submits(cp)); n != 0 {
			t.Fatalf("a mount that only read committed %d time(s)", n)
		}
		if !m.isClean() || !m.UnsavedSince().IsZero() {
			t.Fatalf("the mount's bookkeeping reads as unsaved (clean %v, since %v)", m.isClean(), m.UnsavedSince())
		}
		// commit=false: hold, the guest unmount's writeback, close discarding.
		m.Hold(MaxHold)
		m.signalGuestFlush()
		t0 := time.Now()
		if err := m.Close(context.Background(), CloseOpts{Discard: true}); err != nil {
			t.Fatal(err)
		}
		if took := time.Since(t0); took > time.Second {
			t.Fatalf("the detach took %s", took)
		}
		if n := len(submits(cp)); n != 0 {
			t.Fatalf("the detach committed %d time(s)", n)
		}
	})

	t.Run("a real write carries it", func(t *testing.T) {
		m, cp := bookkeepingMount(t)
		writeUnits(t, m, mount)
		m.signalGuestFlush()
		time.Sleep(time.Second)
		if n := len(submits(cp)); n != 0 {
			t.Fatalf("a mount that only read committed %d time(s)", n)
		}
		file := bytes.Repeat([]byte{'f'}, UnitSize)
		writeUnits(t, m, map[int64][]byte{5000: file})
		m.signalGuestFlush()
		deadline := time.Now().Add(10 * time.Second)
		for len(submits(cp)) == 0 && time.Now().Before(deadline) {
			time.Sleep(20 * time.Millisecond)
		}
		reqs := submits(cp)
		if len(reqs) != 1 {
			t.Fatalf("%d commits after a real write, want 1", len(reqs))
		}
		// Block 0 (the superblock), 19 (the file) and 4224 (the journal).
		if got := reqs[0].Stats.DirtyBlocks; got != 3 {
			t.Fatalf("the commit holds %d blocks, want the write and the mount's bookkeeping (3)", got)
		}
		mount[5000] = file
		for u, want := range mount {
			got := make([]byte, UnitSize)
			if err := m.readAt(context.Background(), got, u*UnitSize); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, want) {
				t.Fatalf("unit %d reads back changed after the commit", u)
			}
		}
	})
}
