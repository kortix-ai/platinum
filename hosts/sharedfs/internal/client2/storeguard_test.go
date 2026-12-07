package client2

import (
	"fmt"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// swapStore: every metad of the set restarted on kv (a metad pointed at
// another store: a wrong DSN, a wiped or restored store, a copy).
func (m *metadSet) swapStore(kv metad.KV) {
	for i := range m.srv {
		m.kill(i)
	}
	m.mu.Lock()
	m.kv = kv
	m.mu.Unlock()
	for i := range m.srv {
		m.start(i)
	}
}

func waitStore(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for end := time.Now().Add(15 * time.Second); !cond(); {
		if time.Now().After(end) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// A mount whose metads come back on another store, or on its own store
// gone back in time, refuses it: it adopts nothing (its resume position
// stays), every call fails with EIO, and nothing is written into that
// store; once the right store is served again it resumes. Restarts and
// failover on the same store, and a copy that carries the heads over, are
// accepted.
func TestClientRefusesOtherOrOlderStore(t *testing.T) {
	m := newMetadSet(t, 2)
	orig := m.kv
	newClient := func(id string) *Client {
		c, err := New(Config{Metad: strings.Join(m.ops, ","), HTTP: strings.Join(m.htp, ","), Vol: "rs", Cache: t.TempDir(), ID: id, Mountpoint: "/x", NoLeases: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		return c
	}
	c := newClient("A")
	mk := func(name string) syscall.Errno {
		_, e := c.LibMkdir(wire2.RootIno, name)
		return e
	}
	stamp := func() string { return c.k.stamp.Load().(string) }
	// mk and wait until the client applied its own event
	mkApplied := func(name string) {
		t.Helper()
		before := stamp()
		if e := mk(name); e != 0 {
			t.Fatalf("mkdir %s: %v", name, e)
		}
		waitStore(t, "the event of "+name, func() bool { return stamp() > before })
	}
	mkApplied("d1")
	if c.k.storeID == "" {
		t.Fatal("the client was given no store id")
	}

	// same store: failover between the two metads, and a restart of both
	m.kill(0)
	mkApplied("d2")
	m.start(0)
	m.kill(1)
	mkApplied("d3")
	m.start(1)
	m.swapStore(orig)
	mkApplied("d4")

	earlier := orig.(interface{ Clone() metad.KV }).Clone()
	mkApplied("d5")
	pos := stamp()

	refusedNow := func(what string) {
		t.Helper()
		n := c.stats.storeRefused.Load()
		waitStore(t, "a refusal ("+what+")", func() bool { return c.stats.storeRefused.Load() > n })
		t0 := time.Now()
		if e := mk("x-" + what); e != syscall.EIO {
			t.Fatalf("%s: mkdir answered %v, want EIO", what, e)
		}
		if d := time.Since(t0); d > 5*time.Second {
			t.Fatalf("%s: EIO after %v, want at once", what, d)
		}
		if got := stamp(); got != pos {
			t.Fatalf("%s: the client moved its position from %s to %s", what, pos, got)
		}
	}

	// the store went back in time (same id, head below the client's)
	m.swapStore(earlier)
	refusedNow("older")
	// a blank store (another id)
	m.swapStore(metad.NewMemKV())
	refusedNow("blank")

	// neither got anything from the refused client: a fresh client reads
	// the older copy as it was
	m.swapStore(earlier)
	b := newClient("B")
	for _, n := range []string{"d5", "x-older", "x-blank"} {
		if _, e := b.LibServerLookup(wire2.RootIno, n); e != syscall.ENOENT {
			t.Fatalf("older store: %s: %v, want ENOENT", n, e)
		}
	}

	// the right store again: resumed
	m.swapStore(orig)
	waitStore(t, "the reconnect", func() bool { return c.k.connected() && !c.k.refused.Load() })
	mkApplied("d6")

	// a copy that carries the heads (metad-kvcopy): accepted, same id
	m.swapStore(orig.(interface{ Clone() metad.KV }).Clone())
	mkApplied("d7")
	if _, e := c.LibServerLookup(wire2.RootIno, "d5"); e != 0 {
		t.Fatalf("copy: d5: %v", e)
	}
}

// The same on a Postgres store (SFS_PG=dsn): restarts of and failover
// between two metads are accepted (the heads they read never go below a
// position a client was given), a blank store is refused, the store again
// is accepted.
func TestClientStoreGuardPg(t *testing.T) {
	dsn := os.Getenv("SFS_PG")
	if dsn == "" {
		t.Skip("needs SFS_PG")
	}
	kv, err := metad.OpenKV("pg", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer kv.Close()
	m := newMetadSetOn(t, 2, kv, fmt.Sprintf("sgtest%d", time.Now().UnixNano()))
	c, err := New(Config{Metad: strings.Join(m.ops, ","), HTTP: strings.Join(m.htp, ","), Vol: "pv", Cache: t.TempDir(), ID: "A", Mountpoint: "/x", NoLeases: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	stamp := func() string { return c.k.stamp.Load().(string) }
	mk := func(name string) {
		t.Helper()
		before := stamp()
		if _, e := c.LibMkdir(wire2.RootIno, name); e != 0 {
			t.Fatalf("mkdir %s: %v", name, e)
		}
		waitStore(t, "the event of "+name, func() bool { return stamp() > before })
	}
	for i := 0; i < 3; i++ {
		mk(fmt.Sprintf("a%d", i))
		m.kill(i % 2)
		mk(fmt.Sprintf("b%d", i))
		m.start(i % 2)
	}
	m.swapStore(kv)
	mk("c")
	if n := c.stats.storeRefused.Load(); n != 0 {
		t.Fatalf("%d refusals on the same store", n)
	}

	m.swapStore(metad.NewMemKV())
	waitStore(t, "a refusal", func() bool { return c.stats.storeRefused.Load() > 0 })
	if _, e := c.LibMkdir(wire2.RootIno, "x"); e != syscall.EIO {
		t.Fatalf("mkdir on a blank store: %v, want EIO", e)
	}
	m.swapStore(kv)
	waitStore(t, "the reconnect", func() bool { return c.k.connected() && !c.k.refused.Load() })
	mk("d")
}
