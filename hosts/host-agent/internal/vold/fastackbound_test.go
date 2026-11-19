//go:build linux

package vold

import (
	"bytes"
	"context"
	"runtime"
	"testing"
	"time"
)

// A format 1 fast ack pins its blocks on L1 until their PUTs land, so it is
// held to the same unsaved bounds as a format 2 commit behind its ack: what
// does not fit is stored in S3 before the ack. Without it a long S3 outage
// pinned every commit's blocks until the data disk filled. The bytes count
// until each PUT lands.
func TestFastAckFormat1HeldToTheUnsavedBounds(t *testing.T) {
	old := behindMountMax
	behindMountMax = 2 * BlockSize
	t.Cleanup(func() { behindMountMax = old })
	m, cp, _ := newFastMount(t, 8*BlockSize, false)
	l2 := &memL2{m: map[string][]byte{}}
	m.d.cfg.L2 = l2
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	m.st.Policy.L2, m.st.Policy.FastAck = true, true
	m.d.s3Queue = make(chan fastAckPut, 64) // nothing stores them yet
	ctx := context.Background()

	write := func(blks ...int64) []string {
		var shas []string
		for _, b := range blks {
			raw := bytes.Repeat([]byte{byte(b + 1), 7}, BlockSize/2)
			if err := m.writeAt(ctx, raw, b*BlockSize); err != nil {
				t.Fatal(err)
			}
			shas = append(shas, sum(raw).String())
		}
		return shas
	}
	stored := func(shas []string) int {
		n := 0
		for _, s := range shas {
			if ok, _ := m.d.cfg.Store.Has(ctx, m.org(), s); ok {
				n++
			}
		}
		return n
	}

	shas := write(0, 1, 2, 3)
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if got := len(cp.reqs[len(cp.reqs)-1].PendingBlocks); got != 2 {
		t.Fatalf("%d blocks fast-acked, want the mount's bound of 2", got)
	}
	if got := stored(shas); got != 2 {
		t.Fatalf("%d blocks stored before the ack, want the 2 over the bound", got)
	}
	if got := m.faUnsaved.Load(); got != 2*BlockSize {
		t.Fatalf("mount unsaved %d, want %d", got, 2*BlockSize)
	}

	// The bound is full: the next commit stores everything before its ack.
	shas = write(4, 5)
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if got := len(cp.reqs[len(cp.reqs)-1].PendingBlocks); got != 0 {
		t.Fatalf("%d blocks fast-acked over a full bound", got)
	}
	if got := stored(shas); got != 2 {
		t.Fatalf("%d of 2 blocks stored before the ack", got)
	}

	// Their PUTs land: the bytes are no longer counted.
	go m.d.fastAckLoop()
	eventually(t, "the fast-acked bytes released as their PUTs land", func() bool {
		return m.faUnsaved.Load() == 0 && m.d.faUnsaved.Load() == 0
	})
}

// Commits tracked while s3Queue is full wait in one backlog, not in a
// goroutine each: under a long S3 outage every commit's sender used to stay
// blocked for as long as it lasted.
func TestFastAckBacklogHasOneSender(t *testing.T) {
	m := newTestMount(t, 2*BlockSize)
	d := m.d
	d.s3Queue = make(chan fastAckPut) // never drained: every put waits
	before := runtime.NumGoroutine()
	for i := 0; i < 200; i++ {
		raw := bytes.Repeat([]byte{byte(i), byte(i >> 8), 3}, BlockSize/4)
		d.trackFastAck("vc_bl"+string(rune('a'+i%26))+string(rune('a'+i/26)), "vc_bl", "org", []string{sum(raw).String()}, nil)
	}
	time.Sleep(50 * time.Millisecond)
	if grew := runtime.NumGoroutine() - before; grew > 10 {
		t.Fatalf("%d goroutines wait on a full s3Queue for 200 commits; want one sender", grew)
	}
	if got := d.faUnsaved.Load(); got != 200*BlockSize {
		t.Fatalf("host unsaved %d, want %d", got, 200*BlockSize)
	}
}
