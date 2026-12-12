package client2

import "testing"

// Done is the smallest id that may still be sent: a batch is open from its
// id until the commit that covers it, or until its lease's journal is gone.
func TestDoneBelow(t *testing.T) {
	c := &Client{k: &conn{}}
	c.k.nextID.Store(100)
	if d := c.doneBelow(); d != 101 {
		t.Fatalf("nothing open: %d", d)
	}
	l1, l2 := &lease{}, &lease{}
	a := c.newOpenID(l1, 10) // 101
	b := c.newOpenID(l1, 20) // 102
	s := c.newOpenID(l2, 0)  // 103: a shared op, closed by id
	if d := c.doneBelow(); d != a {
		t.Fatalf("open %d %d %d: done %d", a, b, s, d)
	}
	c.closeThrough(l1, 10)
	if d := c.doneBelow(); d != b {
		t.Fatalf("after commit through 10: %d", d)
	}
	c.closeThrough(l2, 1000) // does not close an op closed by id
	if d := c.doneBelow(); d != b {
		t.Fatalf("closeThrough closed another lease's or a by-id op: %d", d)
	}
	c.closeLease(l1)
	if d := c.doneBelow(); d != s {
		t.Fatalf("after l1's journal is gone: %d", d)
	}
	c.closeID(s)
	if d := c.doneBelow(); d != 104 {
		t.Fatalf("all closed: %d", d)
	}
}
