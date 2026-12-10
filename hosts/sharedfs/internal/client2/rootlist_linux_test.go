//go:build linux

package client2

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A new mount reads the root's listing while its kernel mount is set up:
// the first path walk and the first readdir of the root are answered from
// that, with no round trip of their own.
func TestFUSERootListedAtMount(t *testing.T) {
	mnts, cs := fuseClients(t, 1, nil)
	for _, n := range []string{"a", "b", "c"} {
		if err := os.WriteFile(filepath.Join(mnts[0], n), []byte(n), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if errno := cs[0].LibFsync(1); errno != 0 {
		t.Fatal(errno)
	}
	got := make(chan *Client, 1)
	testMounted = func(c *Client) { got <- c }
	m := filepath.Join(t.TempDir(), "m")
	os.MkdirAll(m, 0o755)
	a := cs[0].cfg
	go Mount(Config{Metad: a.Metad, HTTP: a.HTTP, Vol: a.Vol, Cache: t.TempDir(), ID: "fuse-late", Mountpoint: m, ReqTimeout: 5 * time.Second})
	var c *Client
	select {
	case c = <-got:
	case <-time.After(10 * time.Second):
		t.Fatal("mount did not come up")
	}
	t.Cleanup(func() { syscall.Unmount(m, 2) })
	if b, err := os.ReadFile(filepath.Join(m, "b")); err != nil || string(b) != "b" {
		t.Fatalf("read b: %q %v", b, err)
	}
	ents, err := os.ReadDir(m)
	if err != nil || len(ents) != 3 {
		t.Fatalf("readdir: %d entries, %v", len(ents), err)
	}
	if n := c.stats.rd[rdLookupNoDir].Load(); n != 0 {
		t.Fatalf("%d lookups in the root went to metad for want of its listing", n)
	}
	if n := c.stats.rd[rdLookupCache].Load(); n == 0 {
		t.Fatal("the lookup of b was not answered from the root's listing")
	}
}
