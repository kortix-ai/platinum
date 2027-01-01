package client2

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A reply can be newer than the stream: metad's tailer reads the log after
// the commit (a reply on another connection may leave first), hostd may relay
// a reply ahead of ring events, and an applier may hold received frames. The
// event that the reply already includes then applies on top of it. Events
// that carry the record's new value converge (a later event or the same
// value); a delta does not: a rename over one name of a hard-linked file
// decremented the cached nlink, once more than the server did (the
// "nlink one behind" of TestFilteredResumeAcrossReconnects).
// Deterministic: the guest's applier holds the rename's event while a forced
// getattr caches the post-rename inode; then the event applies.
func TestRenameOverLinkAfterNewerReply(t *testing.T) {
	for _, filter := range []bool{false, true} {
		r := newFilterRig(t, filter)
		w := r.direct("w")
		g := r.guest("g")
		mk := func(req wire2.Req) *wire2.RespL {
			resp, _ := w.Do(wire2.ReqL{Req: req}, 5*time.Second)
			if resp == nil || resp.Errno != 0 {
				t.Fatalf("%s: %+v", req.Op, resp)
			}
			return resp
		}
		d := mk(wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: "d", Mode: 0o755}).Inode.Ino
		f := mk(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "f", Mode: 0o644}).Inode.Ino
		mk(wire2.Req{Op: wire2.OLink, Ino: f, Parent: d, Name: "l1"})
		mk(wire2.Req{Op: wire2.OLink, Ino: f, Parent: d, Name: "l2"})
		x := mk(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "x", Mode: 0o644})
		checkCache(t, g, w, x.Stamp)
		// cache /d and f (nlink 3); a listing that raced an event is not
		// cached, so ask until it is
		for i := 0; g.cachedInode(f) == nil || g.cachedInode(d) == nil; i++ {
			if i == 100 {
				t.Fatalf("filter=%v: setup: f never cached", filter)
			}
			g.lookup(wire2.RootIno, "d")
			g.readdir(d)
		}
		if in := g.cachedInode(f); in.Nlink != 3 {
			t.Fatalf("filter=%v: setup: cached %+v", filter, in)
		}
		g.testHold.Store(true)
		rn := mk(wire2.Req{Op: wire2.ORename, Parent: d, Name: "x", Parent2: d, Name2: "l2"}) // f: nlink 3 -> 2
		deadline := time.Now().Add(5 * time.Second)
		for {
			g.emu.Lock()
			n := len(g.evq) + len(g.applying) // the applier takes a batch before it stalls
			g.emu.Unlock()
			if n > 0 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("filter=%v: rename event never reached the guest", filter)
			}
			time.Sleep(time.Millisecond)
		}
		if in, errno := g.getattr(f, true); errno != 0 || in.Nlink != 2 {
			t.Fatalf("filter=%v: getattr %+v %v", filter, in, errno)
		}
		g.testHold.Store(false)
		if bad := checkCache(t, g, w, rn.Stamp); len(bad) > 0 {
			t.Fatalf("filter=%v: %v", filter, bad)
		}
	}
}

// The same for dentries: a listing newer than a rename event already shows
// the source name reused for another inode. The event moves the inode it
// names, not whatever the cached source dentry holds now, and leaves the
// newer source dentry alone (the field failure "dir D entry n3 cached ->
// 1170, server -> 1036": the source name's later inode moved into n3).
func TestRenameEventDoesNotMoveANewerDentry(t *testing.T) {
	r := newFilterRig(t, true)
	g := r.guest("g")
	const d1, d2, a, z = 5001, 5002, 5003, 5004
	g.mu.Lock()
	g.dirs[d1] = &dirc{ents: map[string]wire2.Dirent{"n1": {Name: "n1", Ino: z, Type: "f"}}, complete: true} // a moved out, z created at n1
	g.dirs[d2] = &dirc{ents: map[string]wire2.Dirent{}, complete: true}
	g.mu.Unlock()
	g.applyEvent(&wire2.Event{Stamp: "00000000000000020000", Kind: wire2.EvRename, By: "w", Parent: d1, Name: "n1", Parent2: d2, Name2: "n3", Ino: a})
	g.mu.Lock()
	defer g.mu.Unlock()
	if e, ok := g.dirs[d2].ents["n3"]; ok && e.Ino != a {
		t.Fatalf("n3 -> %d, want %d or not cached", e.Ino, a)
	}
	if e := g.dirs[d1].ents["n1"]; e.Ino != z {
		t.Fatalf("the newer n1 -> %d was dropped or changed (want %d)", e.Ino, z)
	}
}
