package metad

import (
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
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

// A merge publish that grows a file past many chunks it names no bytes of
// stores (claims) the zero chunk once for the plan, not once a chunk: a
// file grown by a terabyte would otherwise store it 262144 times, each a
// hash of a chunk of zeros and a copy to the peer, inside one publish.
func TestZeroChunkClaimedOncePerMerge(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	f := c.ok(create(root, "sparse")).Inode.Ino
	const n = 400
	size := int64(n)*wire2.ChunkSize + 100 // 400 zero chunks and a tail
	in := c.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: size, Mtime: 1, Merge: true,
		Patch: []wire2.PatchEnt{{I: n, M: true, R: []int64{0, 100}}}, Data: make([]byte, 100)}).Inode
	if in.Size != size || in.NChunks != n+1 {
		t.Fatalf("grown to %d bytes, %d chunks", in.Size, in.NChunks)
	}
	// the full-length zero chunk once a plan (the premerge's and the
	// transaction's); the 100-byte tail was written: a job, not a zero chunk
	if z := e.s.stats.zeroClaims.Load(); z < 1 || z > 2 {
		t.Fatalf("%d zero chunk claims for one merge of %d zero chunks, want one a plan", z, n)
	}
}

func TestZeroChunkName(t *testing.T) {
	if got := shaHex(make([]byte, 1<<20)); got != zeroChunk {
		t.Fatalf("zeroChunk = %s, the 1 MiB zero chunk is %s", zeroChunk, got)
	}
}
