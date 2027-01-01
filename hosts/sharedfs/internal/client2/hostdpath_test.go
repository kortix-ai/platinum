package client2

import (
	"fmt"
	"net"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/hostd"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The same contract through a per-host aggregator: guest → hostd → (cut) →
// metad. Leases, generations and idempotency keys are the guest's own
// (hostd sessions), so expiry-with-unflushed-work replays, and a conflict
// is reported, exactly as on a direct connection.
func viaHostd(t *testing.T, e *henv) (string, string) {
	pu, err := netfault.Listen("127.0.0.1:0", e.ops) // hostd → metad, partitionable
	if err != nil {
		t.Fatal(err)
	}
	ph, _ := netfault.Listen("127.0.0.1:0", e.http)
	h, err := hostd.New(hostd.Config{Metad: pu.Addr(), MetadHTTP: ph.Addr(), ID: "h1", Allow: "any"})
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	h.Serve(ol, hl, nil)
	// the env's cut/heal now partition the hostd from metad
	e.pops, e.phtp = pu, ph
	t.Cleanup(func() { pu.Close(); ph.Close() })
	return ol.Addr().String(), hl.Addr().String()
}

func (e *henv) clientAt(id, cache, ops, http string, rt time.Duration) *Client {
	if cache == "" {
		cache = e.t.TempDir()
	}
	c, err := New(Config{Metad: ops, HTTP: http, Vol: "hv", Cache: cache, ID: id, Mountpoint: "/x", ReqTimeout: rt})
	if err != nil {
		e.t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		e.t.Fatal(err)
	}
	e.all = append(e.all, c)
	return c
}

func TestThroughHostdLongPartition(t *testing.T) {
	for _, conflict := range []bool{false, true} {
		t.Run(fmt.Sprintf("conflict=%v", conflict), func(t *testing.T) {
			e := newHenv(t, 2*time.Second)
			hops, hhttp := viaHostd(t, e)
			a := e.clientAt("g1", "", hops, hhttp, 1500*time.Millisecond)
			b := e.client("b", "", false, 3*time.Second)
			d := leasedDir(t, a, "hp")
			e.cut()
			lcreate(t, a, d, "f0", "v0")
			lcreate(t, a, d, "f1", "v1")
			time.Sleep(3 * time.Second) // expired at metad
			if conflict {
				bino, _ := b.allocIno()
				if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "fromB", Mode: 0o644, NewIno: bino}); errno != 0 {
					t.Fatal(errno)
				}
			}
			time.Sleep(time.Second)
			e.heal()
			if !conflict {
				waitFor(t, func() bool { return a.flushFor(d) == 0 })
				if got := strings.Join(names(t, b, d), ","); got != "f0,f1" || len(a.Losses()) != 0 {
					t.Fatalf("server %s, losses %v", got, a.Losses())
				}
				return
			}
			waitFor(t, func() bool { return len(a.Losses()) == 2 })
			if got := strings.Join(names(t, b, d), ","); got != "fromB" {
				t.Fatalf("server %s", got)
			}
		})
	}
}

func TestThroughHostdCrashReplay(t *testing.T) {
	e := newHenv(t, 1500*time.Millisecond)
	hops, hhttp := viaHostd(t, e)
	cache := t.TempDir()
	a := e.clientAt("g2", cache, hops, hhttp, 2*time.Second)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "hc")
	lcreate(t, a, d, "x0", "0")
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	e.cut()
	lcreate(t, a, d, "x1", "1")
	a.Close() // dies with x1 journaled, maybe sent (held by the cut)
	time.Sleep(2 * time.Second)
	e.heal()
	a2 := e.clientAt("g2", cache, hops, hhttp, 2*time.Second)
	if got := strings.Join(names(t, b, d), ","); got != "x0,x1" || len(a2.Losses()) != 0 {
		t.Fatalf("after replay through hostd: %s losses %v", got, a2.Losses())
	}
	if _, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "x1"}); errno != 0 {
		t.Fatal(errno)
	}
	_ = syscall.EIO
}
