package metad

import (
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// namesPlus pages readdir-plus the way the FUSE client does (it stops at
// the first empty page).
func (c *tc) namesPlus(dir uint64, limit int) []string {
	c.t.Helper()
	var out []string
	cur := ""
	for i := 0; i < 10000; i++ {
		r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: dir, Cursor: cur, Limit: limit}, Plus: true})
		if r.Errno != 0 {
			c.t.Fatalf("readdir plus: %d %s", r.Errno, r.Detail)
		}
		for _, d := range r.Dirents {
			out = append(out, d.Name)
		}
		if r.Cursor == "" || len(r.Dirents) == 0 {
			return out
		}
		cur = r.Cursor
	}
	c.t.Fatal("readdir did not terminate")
	return nil
}

// A fork lists a dir whose parent layer gained many names after the fork
// point: the parent layer's live scan fills its page with names its history
// hides at the fork point, so that layer returns no entries yet says
// "more". The merge must continue from the layer's scan frontier (it used
// to index the empty list and panic the daemon), and pages must not come
// back empty while names remain (the client stops at an empty page).
func TestDirListLayerFrontierEmptyPage(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("fr", "P", false, "")
	d := p.ok(mkdir(root, "d")).Inode.Ino
	p.ok(create(d, "zz-before")) // sorts after every later name
	p.fork("fr-kid", "")
	var ws []func() *wire2.Resp
	for i := 0; i < 2500; i++ { // parent bulk-creates after the fork
		ws = append(ws, p.send(create(d, fmt.Sprintf("a%05d", i))))
	}
	for _, w := range ws {
		w()
	}
	k := e.dial("fr-kid", "K", false, "")
	k.ok(create(d, "kid-own"))
	exp := []string{"kid-own", "zz-before"}
	sort.Strings(exp)
	for _, lim := range []int{1, 100, 1000, 10000} {
		if got := k.namesPlus(d, lim); strings.Join(got, ",") != strings.Join(exp, ",") {
			t.Fatalf("plus limit %d: got %v want %v", lim, got, exp)
		}
		if got := k.names(d, lim); strings.Join(got, ",") != strings.Join(exp, ",") {
			t.Fatalf("limit %d: got %v want %v", lim, got, exp)
		}
	}
	if n := len(p.namesPlus(d, 1000)); n != 2501 {
		t.Fatalf("parent lists %d names", n)
	}
}

// A panic while serving one request fails that request with EIO; the
// daemon and the connection keep serving.
func TestRequestPanicFailsOnlyThatRequest(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("pv", "P", false, "")
	f := func() { panic("injected") }
	testRenewHold.Store(&f)
	r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}})
	testRenewHold.Store(nil)
	if r.Errno != wire2.EIO {
		t.Fatalf("panicking request: errno %d %s", r.Errno, r.Detail)
	}
	c.ok(mkdir(root, "still-serving"))
}
