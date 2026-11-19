package main

import (
	"reflect"
	"testing"
)

func TestACLRoundTripAndCanonicalOrder(t *testing.T) {
	a := aclFromMode(0o640).withUser(1610612741, aclPermR).withUser(1610612740, aclPermR|aclPermX)
	want := posixACL{
		{Tag: aclUserObj, Perm: 6, ID: aclUndefinedID},
		{Tag: aclUser, Perm: 5, ID: 1610612740},
		{Tag: aclUser, Perm: 4, ID: 1610612741},
		{Tag: aclGroupObj, Perm: 4, ID: aclUndefinedID},
		{Tag: aclMask, Perm: 5, ID: aclUndefinedID},
		{Tag: aclOther, Perm: 0, ID: aclUndefinedID},
	}
	if !reflect.DeepEqual(a, want) {
		t.Fatalf("got %+v\nwant %+v", a, want)
	}
	b := a.encode()
	if len(b) != 4+8*len(want) || b[0] != 2 || b[1] != 0 {
		t.Fatalf("encoded header/length wrong: % x", b[:8])
	}
	back, err := parseACL(b)
	if err != nil || !reflect.DeepEqual(back, want) {
		t.Fatalf("round trip: %+v %v", back, err)
	}
	if _, err := parseACL(b[:5]); err == nil {
		t.Fatal("a truncated value must not parse")
	}
	bad := append([]byte(nil), b...)
	bad[0] = 1
	if _, err := parseACL(bad); err == nil {
		t.Fatal("a wrong version must not parse")
	}
}

// The mask is what makes a named entry effective, and the mode's group bits
// show it: it must always be the union of the group class.
func TestACLMaskTracksNamedEntries(t *testing.T) {
	dir := aclFromMode(0o755).withBase(aclGroupObj, 0).withBase(aclOther, 0)
	if dir.base(aclUserObj) != 7 || dir.base(aclGroupObj) != 0 || dir.base(aclOther) != 0 || len(dir) != 3 {
		t.Fatalf("locked dir: %+v", dir)
	}
	a := dir.withUser(10, aclPermX)
	b := a.withUser(11, aclPermX)
	if b.effectiveUserPerm(10) != aclPermX || b.effectiveUserPerm(11) != aclPermX {
		t.Fatalf("both entries effective: %+v", b)
	}
	// Removing one VM's entry leaves the other's effective perm unchanged.
	c := b.withoutUser(10)
	if c.effectiveUserPerm(11) != aclPermX {
		t.Fatalf("revoking 10 cut 11: %+v", c)
	}
	if _, ok := c.userPerm(10); ok {
		t.Fatal("10 still present")
	}
	// The last named entry gone: the minimal ACL again (no mask), so the kernel
	// drops the xattr and the mode is what it was.
	d := c.withoutUser(11)
	if !reflect.DeepEqual(d, dir) {
		t.Fatalf("after the last revoke: %+v, want the minimal %+v", d, dir)
	}
	// Locking again (another clone) keeps every existing entry and its mask.
	e := b.withBase(aclGroupObj, 0).withBase(aclOther, 0)
	if e.effectiveUserPerm(10) != aclPermX || e.effectiveUserPerm(11) != aclPermX {
		t.Fatalf("re-locking dropped a grant: %+v", e)
	}
	// A file's own group bits stay in the mask: a 0644 file keeps r for its group.
	f := aclFromMode(0o644).withUser(12, aclPermR)
	if f.base(aclGroupObj) != aclPermR || f.effectiveUserPerm(12) != aclPermR {
		t.Fatalf("file: %+v", f)
	}
	// Replacing an entry does not duplicate it.
	if g := f.withUser(12, aclPermR|aclPermW); len(g.users()) != 1 || g.effectiveUserPerm(12) != aclPermR|aclPermW {
		t.Fatalf("replace: %+v", g)
	}
}
