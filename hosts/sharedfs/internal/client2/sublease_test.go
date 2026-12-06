package client2

import (
	"fmt"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A recall waits for a sublease: another client's create in the subtree
// does not happen before the term runs out, or before the holder lets go,
// whichever comes first. Without the wait (subleaseWait) b's create lands
// while the guest relying on the sublease still answers "no such file".
func TestSubleaseHoldsARecall(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	v, errno := a.sublease(d)
	if errno != 0 || !strings.HasPrefix(string(v), "ok ") {
		t.Fatalf("sublease: %q %v", v, errno)
	}

	// Not let go: b's create waits for the term.
	t0 := time.Now()
	ino, _ := b.allocIno()
	if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "x", Mode: 0o644, NewIno: ino}); errno != 0 {
		t.Fatalf("b create: %v", errno)
	}
	if took := time.Since(t0); took < subleaseTerm-300*time.Millisecond {
		t.Errorf("b's create took %v: the recall did not wait for the sublease (%v)", took, subleaseTerm)
	}
	if v, errno := a.sublease(d); errno == 0 && strings.HasPrefix(string(v), "ok ") {
		t.Errorf("a sublease after the recall: %q", v)
	}

	// Let go at once: the recall goes on at once.
	d2 := sharedMkdir(t, a, 1, "d2")
	a.requestLease(d2, "test")
	waitLease(t, a, d2)
	v, errno = a.sublease(d2)
	if errno != 0 || !strings.HasPrefix(string(v), "ok ") {
		t.Fatalf("sublease d2: %q %v", v, errno)
	}
	var key string
	var seq uint64
	fmt.Sscanf(string(v), "ok %s %d", &key, &seq)
	done := make(chan time.Duration, 1)
	go func() {
		t0 := time.Now()
		ino, _ := b.allocIno()
		b.call(wire2.Req{Op: wire2.OCreate, Parent: d2, Name: "y", Mode: 0o644, NewIno: ino})
		done <- time.Since(t0)
	}()
	waitFor(t, func() bool {
		v, _ := a.sublease(d2)
		fmt.Sscanf(string(v), "ok %s %d", &key, &seq) // the latest term
		return string(v) == "recall "+key
	})
	// A release decided before a later term leaves that term standing.
	if v, _ := a.sublease(d2); string(v) != "recall "+key {
		t.Fatalf("sublease while recalled: %q", v)
	}
	if errno := a.subleaseRelease(1, []byte(fmt.Sprintf("release %s %d", key, seq))); errno != 0 {
		t.Fatal(errno)
	}
	select {
	case took := <-done:
		if took > time.Second {
			t.Errorf("b's create took %v after the holder let go", took)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("b's create never finished")
	}
	if _, errno := a.sublease(12345); errno != syscall.ENODATA {
		t.Errorf("sublease outside any lease: %v", errno)
	}
}
