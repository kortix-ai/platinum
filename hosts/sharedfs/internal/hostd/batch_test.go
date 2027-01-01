package hostd

import (
	"bytes"
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// pipe sends reqs back to back in one write and returns their responses in
// order (raw guest connection, so the send order is exact).
func (g *fguest) pipe(reqs ...wire2.ReqL) []*wire2.RespL {
	var buf bytes.Buffer
	chs := make([]chan *wire2.RespL, len(reqs))
	g.mu.Lock()
	for i := range reqs {
		g.id++
		reqs[i].ID = g.id
		chs[i] = make(chan *wire2.RespL, 1)
		g.resps[g.id] = chs[i]
		var pl []byte
		if reqs[i].Op == wire2.OBatch {
			pl = wire2.EncodeBatch(&reqs[i])
		}
		wire.WriteFrame(&buf, wire2.FReq, reqs[i], pl)
	}
	g.mu.Unlock()
	g.nc.Write(buf.Bytes())
	out := make([]*wire2.RespL, len(reqs))
	for i, ch := range chs {
		select {
		case out[i] = <-ch:
		case <-time.After(10 * time.Second):
			g.t.Fatalf("no response to pipelined %s #%d", reqs[i].Op, i)
		}
	}
	return out
}

// Lease batches of many guests over one mux connection: each guest's
// batches run under its own identity (lease fencing per guest), batches of
// one lease keep their order inside a session, a session pipelines batches
// of different leases, and another guest cannot use a lease it does not hold.
func TestMuxBatchesPerSession(t *testing.T) {
	r := newRig(t, 1, nil)
	w := r.guest("w", false, nil)
	const n = 8
	gs := make([]*fguest, n)
	dirs := make([][2]uint64, n)
	gens := make([][2]uint64, n)
	firsts := make([]uint64, n)
	for i := range gs {
		gs[i] = r.fguest(t, fmt.Sprintf("bg%d", i), wire2.Hello{All: true})
		for j := 0; j < 2; j++ {
			dirs[i][j] = mustOK(t, w, mkdir(fmt.Sprintf("d%d-%d", i, j))).Inode.Ino
			l := gs[i].do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: dirs[i][j]}})
			if l.Errno != 0 {
				t.Fatalf("lease: %+v", l)
			}
			gens[i][j] = l.Gen
		}
		firsts[i] = gs[i].do(wire2.ReqL{Req: wire2.Req{Op: wire2.OAllocInos}}).First
	}
	done := make(chan error, n)
	for i := range gs {
		go func(i int) {
			g, ino := gs[i], firsts[i]
			for round := 0; round < 10; round++ {
				var reqs []wire2.ReqL
				for j := 0; j < 2; j++ {
					d := dirs[i][j]
					ino++
					name := fmt.Sprintf("f%d", round)
					// same lease twice in a row: the rename depends on the create
					reqs = append(reqs,
						wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: d, Gen: gens[i][j],
							Ops: []wire2.Req{{Op: wire2.OCreate, Parent: d, Name: name + ".tmp", Mode: 0o644, Excl: true, NewIno: ino}}},
						wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: d, Gen: gens[i][j],
							Ops: []wire2.Req{{Op: wire2.ORename, Parent: d, Name: name + ".tmp", Parent2: d, Name2: name}}})
				}
				for k, resp := range g.pipe(reqs...) {
					if resp.Errno != 0 {
						done <- fmt.Errorf("guest %d round %d req %d: errno %d %s", i, round, k, resp.Errno, resp.Detail)
						return
					}
				}
			}
			done <- nil
		}(i)
	}
	for range gs {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	for i := range gs {
		for j := 0; j < 2; j++ {
			got := names(t, w, dirs[i][j])
			if len(got) != 10 || !got["f0"] || !got["f9"] {
				t.Fatalf("guest %d dir %d: %v", i, j, got)
			}
		}
	}
	// fencing is per guest: bg1 cannot flush under bg0's lease
	resp := gs[1].do(wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: dirs[0][0], Gen: gens[0][0],
		Ops: []wire2.Req{{Op: wire2.OCreate, Parent: dirs[0][0], Name: "intruder", Mode: 0o644, NewIno: firsts[1] + 100}}})
	if resp.Errno != wire2.ESTALE {
		t.Fatalf("batch under another guest's lease: %+v", resp)
	}
	st := r.mds[0].Stats()
	t.Logf("metad groups=%v group_batches=%v conns=%v mux_conns=%v", st["groups"], st["group_batches"], st["conns"], st["mux_conns"])
}
