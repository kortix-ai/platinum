package metad

import (
	"strings"
	"testing"
	"time"
)

// A zero tail chunk named again after the sweep trashed it is claimed (put
// back) before the new file names it, as any dedupe hit is: a name reused
// with no claim points at a chunk the sweep is free to delete.
func TestZeroChunkClaimedOnReuse(t *testing.T) {
	f, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "node", 0)
	defer close(quit)
	s := &Server{}
	sha, err := s.zeroChunk(cs, 4096)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "upload", func() bool { return cs.pending.Load() == 0 && f.countKind("recipes") == 1 })

	// two days on: nothing claimed it since, and the sweep took it to trash
	f.age(60 * time.Hour)
	cs.known = knownSet{}
	cs.mu.Lock()
	cs.ents[sha].conf = time.Now().Add(-2 * knownTTL).UnixNano()
	cs.mu.Unlock()
	f.mu.Lock()
	for k, v := range f.objs {
		if rest, ok := strings.CutPrefix(k, "/bkt/t/"); ok && !strings.HasPrefix(rest, "trash/") {
			parts := strings.Split(rest, "/")
			f.objs["/bkt/t/trash/"+parts[0]+"/"+parts[len(parts)-1]] = v
			f.mtime["/bkt/t/trash/"+parts[0]+"/"+parts[len(parts)-1]] = time.Now()
			delete(f.objs, k)
		}
	}
	f.mu.Unlock()
	if f.countKind("recipes") != 0 {
		t.Fatal("recipe not in trash")
	}

	sha2, err := s.zeroChunk(cs, 4096)
	if err != nil || sha2 != sha {
		t.Fatalf("second use: %s %v", sha2, err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for f.countKind("recipes") != 1 || f.countKind("packs") == 0 || cs.pending.Load() != 0 {
		if time.Now().After(deadline) {
			t.Fatalf("a trashed zero chunk was named again without a claim (recipes %d packs %d)",
				f.countKind("recipes"), f.countKind("packs"))
		}
		time.Sleep(20 * time.Millisecond)
	}
}
