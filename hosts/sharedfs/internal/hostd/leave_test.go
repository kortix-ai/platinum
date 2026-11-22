package hostd

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A filtered guest that leaves while its writer still relays a response:
// the ring drops its interest set (nil map) and the relay must not write
// into it ("assignment to entry in nil map" in addInterest, which took the
// whole hostd down). Deterministic part: the exact interleaving on a ring.
func TestRelayAfterLeaveNoPanic(t *testing.T) {
	r := filteredRig(t, nil)
	g := &gconn{s: r.h, sub: true}
	ring := newRing(1<<20, &r.h.st)
	ring.mu.Lock()
	ring.registerInterest(g, nil, nil)
	ring.mu.Unlock()
	ring.dropInterest(g) // leave
	ring.mu.Lock()
	ring.addInterest(g, []ikey{{ino: 42, bits: bAttr}}, 0, true) // the writer's relay
	ring.mu.Unlock()
}

// Stress under -race: guests pipeline lookups and drop the connection at
// once, so responses are relayed around the leave; hostd must survive and
// keep serving.
func TestGuestsLeaveMidRelay(t *testing.T) {
	r := filteredRig(t, nil)
	w := r.guest("w", false, nil)
	d := mustOK(t, w, mkdir("churn")).Inode.Ino
	for i := 0; i < 20; i++ {
		mustOK(t, w, create(fmt.Sprintf("f%d", i), d))
	}
	var wg sync.WaitGroup
	for n := 0; n < 32; n++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			for k := 0; k < 15; k++ {
				g := r.fguest(t, fmt.Sprintf("leaver%d-%d", n, k), wire2.Hello{})
				var reqs []wire2.ReqL
				for i := 0; i < 20; i++ {
					reqs = append(reqs, wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: d, Name: fmt.Sprintf("f%d", i), ID: uint64(1000 + i)}})
				}
				for _, q := range reqs {
					wire.WriteFrame(g.nc, wire2.FReq, q)
				}
				time.Sleep(time.Duration(n%4) * 100 * time.Microsecond)
				g.nc.Close()
			}
		}(n)
	}
	wg.Wait()
	mustOK(t, w, create("still-serving", d))
}
