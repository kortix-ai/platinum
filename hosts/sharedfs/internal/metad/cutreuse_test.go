package metad

import (
	"bytes"
	"math/rand"
	"slices"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

func cutsOf(raw []byte) *cutList {
	cl := &cutList{n: len(raw)}
	off := 0
	for _, n := range cdc.Split(raw) {
		cl.lens = append(cl.lens, n)
		cl.shas = append(cl.shas, volfmt.Sum(raw[off:off+n]))
		off += n
	}
	return cl
}

// reuseCuts finds exactly the pieces a whole cut finds, for edits in the
// middle (same length), appends, truncations and edits at either end.
func TestReuseCutsIsTheWholeCut(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	for it := 0; it < 400; it++ {
		bn := 1 + rng.Intn(1<<20)
		if it%7 == 0 {
			bn = 1 + rng.Intn(64<<10) // small chunks: one piece
		}
		base := make([]byte, bn)
		rng.Read(base)
		if it%5 == 0 { // runs of zeros and repeats (cut points cluster or vanish)
			for i := 0; i < bn/3; i++ {
				base[i] = 0
			}
		}
		raw := slices.Clone(base)
		lo, hi := 0, 0
		switch it % 4 {
		case 0: // pages rewritten in place
			lo = rng.Intn(bn)
			hi = min(bn, lo+1+rng.Intn(16<<10))
			rng.Read(raw[lo:hi])
		case 1: // append
			add := 1 + rng.Intn(64<<10)
			if bn+add > 1<<20 {
				add = 1<<20 - bn
			}
			ext := make([]byte, add)
			rng.Read(ext)
			raw = append(raw, ext...)
			lo, hi = bn, len(raw)
		case 2: // truncate (and maybe rewrite the new tail)
			n := rng.Intn(bn + 1)
			raw = raw[:n]
			lo, hi = n, n
			if n > 0 && rng.Intn(2) == 0 {
				lo = rng.Intn(n)
				rng.Read(raw[lo:n])
				hi = n
			}
		case 3: // two edits far apart: one extent over both
			a, b := rng.Intn(bn), rng.Intn(bn)
			lo, hi = min(a, b), max(a, b)+1
			raw[lo], raw[hi-1] = raw[lo]^0xff, raw[hi-1]^0x55
		}
		want := cutsOf(raw)
		lens, shas := reuseCuts(raw, cutsOf(base), lo, hi)
		if !slices.Equal(lens, want.lens) || !slices.Equal(shas, want.shas) {
			t.Fatalf("iter %d (case %d, base %d, raw %d, extent [%d,%d)): %d pieces, whole cut %d", it, it%4, bn, len(raw), lo, hi, len(lens), len(want.lens))
		}
	}
}

// A delta PUT's upload reuses its base's pieces, and what it stores reads
// back byte-exact from S3 through another store.
func TestDeltaUploadReusesBaseCuts(t *testing.T) {
	_, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "s3", 0)
	defer close(quit)
	put := func(raw []byte, base string, lo, hi int) string {
		sha := shaHex(raw)
		b, fc, err := acceptChunk(sha, dedupe.Encode(raw), map[string][]string{"X-Sfs-Codec": {"1"}})
		if err != nil {
			t.Fatal(err)
		}
		fc.base, fc.lo, fc.hi = base, lo, hi
		if err := cs.putReplicatedA(sha, b, false, fc, func() {}); err != nil {
			t.Fatal(err)
		}
		return sha
	}
	rng := rand.New(rand.NewSource(2))
	cur := make([]byte, 1<<20)
	rng.Read(cur)
	sha := put(cur, "", 0, 0)
	var shas []string
	var raws [][]byte
	for i := 0; i < 8; i++ {
		next := slices.Clone(cur)
		off := rng.Intn(len(next) - 4096)
		rng.Read(next[off : off+4096])
		sha = put(next, sha, off, off+4096)
		cur = next
		shas, raws = append(shas, sha), append(raws, next)
	}
	if n := cs.cutReuse.Load(); n != 8 {
		t.Fatalf("cut reuse %d of 8 delta uploads", n)
	}
	other, q2 := s3Store(t, t.TempDir(), url, "s3", 0)
	defer close(q2)
	for i, sha := range shas {
		got, err := other.GetRaw(sha)
		if err != nil || !bytes.Equal(got, raws[i]) {
			t.Fatalf("delta chunk %d read back from S3: %v", i, err)
		}
	}
}
