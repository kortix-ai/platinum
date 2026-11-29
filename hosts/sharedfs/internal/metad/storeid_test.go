package metad

import (
	"errors"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func init() {
	// a store that is blank every time it is opened, unlike "mem" (which Run
	// accepts blank: it is volatile)
	RegisterKV("blanktest", func(string) (KV, error) { return NewMemKV(), nil })
}

func clearStoreMark(t *testing.T, kv KV, prefix string) {
	t.Helper()
	if _, _, _, err := kv.Update(func(tx Tx) (any, error) { tx.Clear(storeKey(prefix)); return nil, nil }); err != nil {
		t.Fatal(err)
	}
}

func storeMarkOf(t *testing.T, kv KV, prefix string) *storeMark {
	t.Helper()
	r, err := kv.Read(func(tx Tx) (any, error) { return readStoreMark(tx, prefix) })
	if err != nil {
		t.Fatal(err)
	}
	return r.(*storeMark)
}

// A store with no volume and no marker is refused at start-up (a wrong
// DSN or cluster file, a wiped store), unless metad-init marked it as new.
func TestStoreBlankRefused(t *testing.T) {
	kv, prefix := testKV(t)
	t.Cleanup(func() { clearStoreMark(t, kv, prefix) })
	if _, err := CheckStore(kv, prefix); !errors.Is(err, errBlankStore) {
		t.Fatalf("blank store: %v, want refused", err)
	}
	if storeMarkOf(t, kv, prefix) != nil {
		t.Fatal("the refused check wrote a marker")
	}
	cfg := DefaultConfig()
	cfg.KV, cfg.Listen, cfg.HTTP, cfg.Chunks = "blanktest", "127.0.0.1:0", "127.0.0.1:0", t.TempDir()
	if err := Run(cfg); err == nil || !strings.Contains(err.Error(), "refusing to serve") {
		t.Fatalf("Run on a blank store: %v, want refused", err)
	}

	id, err := InitStore(kv, prefix)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := CheckStore(kv, prefix); err != nil || got != id {
		t.Fatalf("after init: %q %v, want %q", got, err, id)
	}
	if _, err := InitStore(kv, prefix); err == nil {
		t.Fatal("a second init was accepted")
	}
	cfg = DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), false
	s, err := New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if s.storeID != id {
		t.Fatalf("metad serves store %q, the marker says %q", s.storeID, id)
	}
}

// A store from before the marker (volumes, no marker) is marked by the
// first metad that opens it, and keeps that id from then on; init refuses
// it (it is not new).
func TestStoreAdoptsExisting(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("old", "c1", true, "")
	root := c.hok.Root.Ino
	c.ok(wire2.Req{Op: wire2.OCreate, Parent: root, Name: "f", Mode: 0o644, Data: []byte("x"), Size: 1})
	clearStoreMark(t, e.kv, e.prefix)

	id, err := CheckStore(e.kv, e.prefix)
	if err != nil {
		t.Fatal(err)
	}
	if m := storeMarkOf(t, e.kv, e.prefix); m == nil || m.ID != id || m.By != "adopt" {
		t.Fatalf("marker %+v, want adopted as %s", m, id)
	}
	if again, err := CheckStore(e.kv, e.prefix); err != nil || again != id {
		t.Fatalf("second open: %q %v, want %q", again, err, id)
	}
	if _, err := InitStore(e.kv, e.prefix); err == nil {
		t.Fatal("init accepted a store with volumes")
	}
}

// A hello naming another store id, or resuming from above the volume's
// head, is refused, and nothing is created or written for it. A hello at
// the head (a plain reconnect), or without the fields (an older client),
// is accepted.
func TestHelloRefusesOtherOrOlderStore(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "c1", true, "")
	if c.hok.Store == "" || c.hok.Store != e.s.storeID {
		t.Fatalf("HelloOK.Store %q, metad serves %q", c.hok.Store, e.s.storeID)
	}
	root := c.hok.Root.Ino
	c.ok(wire2.Req{Op: wire2.OCreate, Parent: root, Name: "f", Mode: 0o644, Data: []byte("x"), Size: 1})
	v, _, err := e.s.volume("v", false)
	if err != nil {
		t.Fatal(err)
	}
	head, err := v.head()
	if err != nil {
		t.Fatal(err)
	}
	h := stampHex(head)

	hello := func(store, from, vol string) wire2.Hello {
		return wire2.Hello{Volume: vol, ClientID: "c2", Epoch: "e2", Create: true, Subscribe: true, Store: store, FromStamp: from}
	}
	if em := helloErr(t, e.ops, "v", hello("0123456789abcdef0123456789abcdef", "", "v")); em.Code != wire2.CodeStoreMismatch {
		t.Fatalf("another store's id: %+v, want %s", em, wire2.CodeStoreMismatch)
	}
	above := append([]byte(nil), head...)
	above[0]++
	em := helloErr(t, e.ops, "v", hello(e.s.storeID, stampHex(above), "v"))
	if em.Code != wire2.CodeStoreMismatch || !strings.Contains(em.Error, "behind") {
		t.Fatalf("resume above the head: %+v, want %s", em, wire2.CodeStoreMismatch)
	}
	// without the store id too (a client that has not been told one)
	if em := helloErr(t, e.ops, "v", hello("", stampHex(above), "v")); em.Code != wire2.CodeStoreMismatch {
		t.Fatalf("resume above the head, no store id: %+v", em)
	}
	// a client that has read a volume never creates it
	if em := helloErr(t, e.ops, "gone", hello("", h, "gone")); em.Code != wire2.CodeStoreMismatch {
		t.Fatalf("resume of a volume the store lacks: %+v", em)
	}
	if _, err := volKeys(e.kv, e.prefix, "gone", false); !errors.Is(err, errNoVolume) {
		t.Fatalf("the refused hello created the volume: %v", err)
	}
	if r := c.ok(wire2.Req{Op: wire2.OReaddir, Ino: root, Limit: 100}); len(r.Dirents) != 1 || r.Dirents[0].Name != "f" {
		t.Fatalf("root after refused hellos: %+v", r.Dirents)
	}

	// accepted: a reconnect at the head with the store's id, and an older
	// client's hello (neither field)
	ok := dialHello(t, mustDial(t, e.ops), hello(e.s.storeID, h, "v"))
	if ok.hok.Head < h || ok.hok.Store != e.s.storeID {
		t.Fatalf("reconnect at the head: %+v", ok.hok)
	}
	dialHello(t, mustDial(t, e.ops), wire2.Hello{Volume: "v", ClientID: "c3", Epoch: "e3", Create: true, Subscribe: true})
}

// checkResume: a position at or below the head passes, above it is
// refused; no position (or a malformed one, which the stream ignores)
// passes.
func TestCheckResume(t *testing.T) {
	head := []byte{0, 0, 0, 0, 0x08, 0x5c, 0x74, 0x2b, 0, 0}
	for _, tc := range []struct {
		from string
		ok   bool
	}{
		{"", true},
		{"zz", true},
		{"00000000085c742b0000", true},
		{"00000000085c742affff", true},
		{"000000003b9b0005ffff", false}, // the rehearsal: a client ahead of the store
		{"00000000085c742b0001", false},
	} {
		err := checkResume(tc.from, head)
		if (err == nil) != tc.ok {
			t.Errorf("from %q: %v, want ok=%v", tc.from, err, tc.ok)
		}
		if err != nil && !errors.Is(err, errStoreMismatch) {
			t.Errorf("from %q: %v is not a store mismatch", tc.from, err)
		}
	}
	if checkResume("00000000000000010000", nil) == nil {
		t.Error("a position on a volume with no head passed")
	}
}
