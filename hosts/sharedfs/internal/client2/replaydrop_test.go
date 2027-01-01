package client2

import (
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A restart replays a journal in which metad refuses one op for a reason
// other than "outside the lease" (a mkdir whose name exists: the dead
// process's cache disagreed with metad). Only that op and the op built on
// it (a create inside the dir) are dropped and reported, each with its
// path; the ops next to it (a create, an unlink) commit.
func TestReplayRefusedOpDropsOnlyItsDependents(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	cache := t.TempDir()
	a := e.client("a", cache, true, 2*time.Second)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "repo")
	lcreate(t, a, d, "x", "x")
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	// metad gets "logs" behind the cache's back (a direct request: the
	// lease is this client's own, so metad lets it through)
	ino, _ := a.allocIno()
	r, errno := a.call(wire2.Req{Op: wire2.OMkdir, Parent: d, Name: "logs", Mode: 0o755, NewIno: ino})
	if errno != 0 {
		t.Fatal(errno)
	}
	// Apply the mkdir event before faking a stale cache. A late event
	// would restore the name before the journaled mkdir.
	if !a.settle(r.Stamp) {
		t.Fatal("mkdir event did not reach the cache")
	}
	a.mu.Lock()
	if dc := a.dirs[d]; dc != nil {
		delete(dc.ents, "logs")
	}
	a.mu.Unlock()
	// the process dies with these acknowledged in its journal only (a batch
	// the flusher sent while cut reaches metad at the heal and is refused)
	e.cut()
	logs := leasedOK(t, a, wire2.OMkdir, d, "logs") // acknowledged on the stale view
	leasedOK(t, a, wire2.OCreate, logs, "HEAD")     // inside it: depends
	leasedOK(t, a, wire2.OCreate, d, "z")           // next to it: independent
	if h, errno := a.leasedUnlink(d, "x"); !h || errno != 0 {
		t.Fatal(h, errno)
	}
	a.Close()
	e.heal()
	a2 := e.client("a", cache, false, 2*time.Second)
	if got := metadNames(t, b, d); got != "logs,z" {
		t.Fatalf("metad has %s, want logs,z (z created and x unlinked by the replay)", got)
	}
	if n := a2.stats.replayedOps.Load(); n != 2 {
		t.Fatalf("replayed %d ops, want 2 (create z, unlink x)", n)
	}
	var lost []string
	reason := map[string]string{}
	for _, lo := range a2.Losses() {
		lost = append(lost, lo.Op+":"+lo.Name)
		reason[lo.Name] = lo.Reason
	}
	sort.Strings(lost)
	if got := strings.Join(lost, " "); got != "create:HEAD mkdir:logs" {
		t.Fatalf("lost %q, want only the refused mkdir and the create inside it", got)
	}
	if want := fmt.Sprintf("mkdir dir %d/logs", d); !strings.Contains(reason["HEAD"], want) {
		t.Fatalf("HEAD's loss reason %q does not name the refused op %q", reason["HEAD"], want)
	}
	if js, _ := filepath.Glob(filepath.Join(cache, "journal-*")); len(js) != 0 {
		t.Fatalf("journal left behind: %v", js)
	}
}
