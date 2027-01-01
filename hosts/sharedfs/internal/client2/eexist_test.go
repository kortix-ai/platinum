package client2

import (
	"net"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// sharedPair: two clients in shared mode (no delegations), as `sfs mount -no-leases`.
func sharedPair(t *testing.T) (*Client, *Client) {
	return sharedPairWithCounter(t, nil)
}
func sharedPairWithCounter(t *testing.T, counter *opCounter) (*Client, *Client) {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	mk := func(id string) *Client {
		c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "lt", Cache: t.TempDir(), ID: id, Mountpoint: "/x", NoLeases: true})
		if err != nil {
			t.Fatal(err)
		}
		if id == "a" && counter != nil {
			c.cfg.OnOp = counter.hook
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		return c
	}
	return mk("a"), mk("b")
}

// git's create_tmpfile on a shared tree: create objects/xx/tmp_obj_* fails
// ENOENT, so it mkdirs objects/xx (another mount made it a moment ago:
// EEXIST) and retries the create. The retry must find the directory even
// while this client's stream has not yet applied the other mount's mkdir.
// Seen as "unable to create temporary file: No such file or directory" in a
// 16-agent x 3-mount git run (swarm/gitcas.sh).
func TestCreateAfterMkdirEEXISTWithLaggingStream(t *testing.T) {
	t.Run("leases", func(t *testing.T) { a, b, _ := realPair(t, nil); createAfterEEXIST(t, a, b) })
	t.Run("shared", func(t *testing.T) { a, b := sharedPair(t); createAfterEEXIST(t, a, b) })
}

func createAfterEEXIST(t *testing.T, a, b *Client) {
	root := uint64(wire2.RootIno)
	objs, e := a.Mkdir(root, "objects", 0o755)
	if e != 0 {
		t.Fatal(e)
	}
	// b knows objects/ and that objects/ab is missing
	if _, e := b.Lookup(objs.Ino, "ab"); e != syscall.ENOENT {
		t.Fatalf("b lookup ab before: %v", e)
	}
	b.testHold.Store(true) // b's stream lags
	defer b.testHold.Store(false)
	if _, e := a.Mkdir(objs.Ino, "ab", 0o755); e != 0 {
		t.Fatal(e)
	}
	if _, e := b.Mkdir(objs.Ino, "ab", 0o755); e != syscall.EEXIST {
		t.Fatalf("b mkdir ab: %v, want EEXIST", e)
	}
	in, e := b.Lookup(objs.Ino, "ab")
	if e != 0 {
		t.Fatalf("b lookup ab after its mkdir got EEXIST: %v (stale negative entry)", e)
	}
	f, _, e := b.Create(in.Ino, "tmp_obj_1", 0o444, true, false)
	if e != 0 {
		t.Fatalf("b create ab/tmp_obj_1: %v", e)
	}
	f.Close()
}
