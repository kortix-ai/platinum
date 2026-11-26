package client2

import (
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A shared-mode op answered ETIMEDOUT must never take effect afterwards. The
// partition holds the request's bytes (as TCP does) and delivers them when it
// heals, after the caller was told the op failed and after a lookup said it
// had not happened: metad must refuse to commit it once the client's
// deadline has passed.
func TestTimedOutSharedOpNeverCommitsLater(t *testing.T) {
	e := newHenv(t, 2*time.Second)
	a := e.client("a", "", true, time.Second)
	b := e.client("b", "", false, 2*time.Second)
	a.cfg.NoLeases = true
	ino, errno := a.allocIno()
	if errno != 0 {
		t.Fatal(errno)
	}
	e.cut()
	_, errno = a.call(wire2.Req{Op: wire2.OCreate, Parent: wire2.RootIno, Name: "late", Mode: 0o644, NewIno: ino})
	if errno != syscall.ETIMEDOUT {
		t.Fatalf("create while cut: %v, want ETIMEDOUT", errno)
	}
	time.Sleep(time.Second)
	e.heal() // the held request reaches metad now
	time.Sleep(7 * time.Second)
	if _, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: wire2.RootIno, Name: "late"}); errno != syscall.ENOENT {
		t.Fatalf("a create answered ETIMEDOUT took effect after the partition healed (lookup: %v)", errno)
	}
}

// The same through a hostd: the deadline travels inside the forwarded
// request, and hostd's resend of an unanswered request after it reconnects
// carries the same deadline (it must not give the op a new life).
func TestTimedOutSharedOpThroughHostdNeverCommitsLater(t *testing.T) {
	e := newHenv(t, 2*time.Second)
	hops, hhttp := viaHostd(t, e) // e.cut now partitions hostd from metad
	a := e.clientAt("g1", "", hops, hhttp, time.Second)
	b := e.client("b", "", false, 2*time.Second)
	a.cfg.NoLeases = true
	ino, errno := a.allocIno()
	if errno != 0 {
		t.Fatal(errno)
	}
	e.cut()
	if _, errno = a.call(wire2.Req{Op: wire2.OCreate, Parent: wire2.RootIno, Name: "lateh", Mode: 0o644, NewIno: ino}); errno != syscall.ETIMEDOUT {
		t.Fatalf("create while hostd is cut off: %v, want ETIMEDOUT", errno)
	}
	time.Sleep(time.Second)
	e.heal() // hostd's held bytes (and its resend after reconnecting) reach metad
	time.Sleep(7 * time.Second)
	if _, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: wire2.RootIno, Name: "lateh"}); errno != syscall.ENOENT {
		t.Fatalf("a create answered ETIMEDOUT through hostd took effect later (lookup: %v)", errno)
	}
}
