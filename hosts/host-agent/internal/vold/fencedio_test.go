//go:build linux

package vold

import (
	"context"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Once fenced, a mount fails the guest's writes, discards and flushes with
// EIO at every durability level (under commit a flush used to be answered at
// once, telling the guest data was kept that the fence drops); reads still
// work. Unfenced, the same requests succeed.
func TestFencedMountFailsWritesAndFlushes(t *testing.T) {
	for _, level := range []string{DurabilityCommit, DurabilityNode, DurabilityPeer} {
		t.Run(level, func(t *testing.T) {
			m, _, _ := newFastMount(t, 8*BlockSize, false)
			m.d.cfg.Store = chainBlockStore{BlockStore: m.d.cfg.Store, chain: volimg.NewMemStore()}
			m.st.Policy.Durability = level
			ctx := context.Background()
			req := func(op uint8, off int64) int32 {
				return m.handle(&ublk.Request{Ctx: ctx, Op: op, Off: off, Len: UnitSize, Buf: fill('W')})
			}
			if got := req(ublk.OpWrite, 0); got != int32(UnitSize) {
				t.Fatalf("unfenced write = %d", got)
			}
			if got := req(ublk.OpFlush, 0); got != 0 {
				t.Fatalf("unfenced flush = %d", got)
			}
			if got := req(ublk.OpDiscard, BlockSize); got != 0 {
				t.Fatalf("unfenced discard = %d", got)
			}

			m.markFenced()
			eio := -int32(syscall.EIO)
			for _, op := range []struct {
				name string
				op   uint8
			}{{"write", ublk.OpWrite}, {"flush", ublk.OpFlush}, {"discard", ublk.OpDiscard}, {"write-zeroes", ublk.OpWriteZeroes}} {
				if got := req(op.op, 2*BlockSize); got != eio {
					t.Fatalf("fenced %s = %d, want EIO", op.name, got)
				}
			}
			if got := req(ublk.OpRead, 0); got != int32(UnitSize) {
				t.Fatalf("fenced read = %d, want it served", got)
			}
		})
	}
}

// reportingFencingCP refuses every commit as fenced and keeps the reports.
type reportingFencingCP struct {
	fencingCP
	reports chan MountReport
}

func (c *reportingFencingCP) ReportMount(_ context.Context, _ string, r MountReport) error {
	c.reports <- r
	return nil
}

// The fence tells the control plane what the generation drops: the bytes
// and 1 MiB blocks of every epoch no commit took, each counted once however
// many epochs wrote it, and the commit they are unsaved since.
func TestFenceReportsWhatItDrops(t *testing.T) {
	m, _, _ := newFastMount(t, 8*BlockSize, false)
	cp := &reportingFencingCP{fencingCP: fencingCP{fastCP: *newFastCP()}, reports: make(chan MountReport, 4)}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	m.st.Generation = 4
	m.st.BaseCommitID = "vc_base"
	m.st.Policy.BackgroundMs = 20
	m.d.mounts[m.key()] = m
	ctx := context.Background()
	write := func(off int64, units int) {
		t.Helper()
		for i := 0; i < units; i++ {
			if err := m.writeAt(ctx, fill('x'), off+int64(i)*UnitSize); err != nil {
				t.Fatal(err)
			}
		}
	}
	// A frozen epoch: units 0-2 of block 0 and one unit of block 2.
	write(0, 3)
	write(2*BlockSize, 1)
	takeEpoch(t, m)
	// The open epoch: units 2-3 of block 0 (one already counted) and one of block 5.
	write(2*UnitSize, 2)
	write(5*BlockSize+7*UnitSize, 1)
	if b, n := m.unsavedFootprint(); b != 6*UnitSize || n != 3 {
		t.Fatalf("footprint = %d bytes in %d blocks, want %d in 3", b, n, 6*UnitSize)
	}

	m.startLoop()
	var r MountReport
	select {
	case r = <-cp.reports:
	case <-time.After(10 * time.Second):
		t.Fatalf("no report after the fence (fenced=%v)", m.Fenced())
	}
	if r.State != "lost" || r.Code != "mount_fenced" || r.Generation != 4 {
		t.Fatalf("report %+v: want lost, mount_fenced, generation 4", r)
	}
	if r.DirtyBytes != 6*UnitSize || r.DroppedBlocks != 3 || r.LastCommitID != "vc_base" {
		t.Fatalf("report %+v: want %d bytes in 3 blocks since vc_base", r, 6*UnitSize)
	}
	select {
	case r2 := <-cp.reports:
		t.Fatalf("a second report %+v: the fence is told once", r2)
	case <-time.After(300 * time.Millisecond):
	}
}
