package metad

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A snapshot named at a point carries the volume's counters as of it: from
// the counters when nothing changed after the point (a checkpoint of the head
// it just read), from another snapshot of the same stamp otherwise.
func TestSnapshotAtCarriesCounters(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("sc", "A", false, "")
	d := c.ok(mkdir(root, "d")).Inode.Ino
	f := c.ok(create(d, "f")).Inode.Ino
	w := pub(c, f, "hello")
	if w.Stamp == "" {
		t.Fatal("a write answers no stamp")
	}
	// a checkpoint names the head it read: nothing changed since
	cp := c.snap("sync-1", wire2.SnapAPI, w.Stamp, false)
	if cp.Errno != 0 || len(cp.Snaps) != 1 || cp.Snaps[0].Files != 2 || cp.Snaps[0].Bytes != 5 {
		t.Fatalf("checkpoint at the head: %+v", cp)
	}
	now := c.snap("c1", wire2.SnapAPI, "", false)
	if now.Snaps[0].Files != 2 || now.Snaps[0].Bytes != 5 {
		t.Fatalf("snapshot now: %+v", now.Snaps)
	}
	// later writes: a tag of the earlier commit takes that commit's counters
	g := c.ok(create(root, "g")).Inode.Ino
	pub(c, g, "a longer file")
	tg := c.snap("tag:v1", wire2.SnapTag, now.Stamp, false)
	if tg.Errno != 0 || tg.Snaps[0].Files != 2 || tg.Snaps[0].Bytes != 5 {
		t.Fatalf("tag of an earlier commit: %+v", tg.Snaps)
	}
	ss := c.snaps()
	if s := ss["tag:v1"]; s.Files != 2 || s.Bytes != 5 {
		t.Fatalf("listed tag: %+v", s)
	}
	if s := ss["sync-1"]; s.Files != 2 || s.Bytes != 5 {
		t.Fatalf("listed checkpoint: %+v", s)
	}
}
