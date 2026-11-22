package metad

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// landScale builds a parent with `base` files in /base, forks it and makes n
// changes in the child. mix=false: n new small files (inline) in dirs of
// 1,000. mix=true: 70% new small files, 10% new chunked files (3 chunks),
// 10% renames of base files into another dir, 5% deletes and 5% content
// changes of base files. Returns the parent's client and the child's name.
func landScale(t *testing.T, e *tenv, vol string, n int, mix bool) (*tc, string) {
	t.Helper()
	p := e.dial(vol, "P-"+vol, false, "")
	nBase := 0
	if mix {
		nBase = n / 5
	}
	bd := p.ok(mkdir(root, "base")).Inode.Ino
	alloc := func(c *tc) func() uint64 {
		var next, end uint64
		return func() uint64 {
			if next == end {
				a := c.ok(wire2.Req{Op: wire2.OAllocInos})
				next, end = a.First, a.First+wire2.InoRange
			}
			next++
			return next - 1
		}
	}
	run := func(c *tc, dir uint64, ops []wire2.Req) {
		gen := c.mustLease(dir)
		for off := 0; off < len(ops); off += 1000 {
			r := c.batch(dir, gen, ops[off:min(off+1000, len(ops))]...)
			if r.Errno != 0 {
				t.Fatalf("batch: %d %s", r.Errno, r.Detail)
			}
		}
		c.unlease(dir, gen)
	}
	pa := alloc(p)
	baseIno := make([]uint64, nBase)
	var ops []wire2.Req
	for i := range nBase {
		baseIno[i] = pa()
		ops = append(ops, wire2.Req{Op: wire2.OCreate, Parent: bd, Name: fmt.Sprintf("b%06d", i), Mode: 0o644, Excl: true, NewIno: baseIno[i], Data: []byte("base"), Size: 4})
	}
	run(p, bd, ops)
	child := vol + "-kid"
	p.fork(child, "")
	k := e.dial(child, "K-"+vol, false, "")
	ka := alloc(k)
	var chunks []string
	if mix {
		for i := range 3 {
			b := []byte(strings.Repeat(string(rune('a'+i)), 5000))
			putChunk(t, e.http, b)
			chunks = append(chunks, shaHex(b))
		}
	}
	nSmall, nChunked, nRen, nDel, nMod := n, 0, 0, 0, 0
	if mix {
		nChunked, nRen, nDel, nMod = n/10, n/10, n/20, n/20
		nSmall = n - nChunked - nRen - nDel - nMod
	}
	ops = nil
	var dirs []uint64
	dir := func(i int) uint64 {
		for i/1000 >= len(dirs) {
			d := ka()
			ops = append(ops, wire2.Req{Op: wire2.OMkdir, Parent: root, Name: fmt.Sprintf("d%03d", len(dirs)), Mode: 0o755, NewIno: d})
			dirs = append(dirs, d)
		}
		return dirs[i/1000]
	}
	f := 0
	for i := 0; i < nSmall; i, f = i+1, f+1 {
		ops = append(ops, wire2.Req{Op: wire2.OCreate, Parent: dir(f), Name: fmt.Sprintf("s%06d", i), Mode: 0o644, Excl: true, NewIno: ka(), Data: []byte("small file"), Size: 10})
	}
	for i := 0; i < nChunked; i, f = i+1, f+1 {
		ino := ka()
		ops = append(ops, wire2.Req{Op: wire2.OCreate, Parent: dir(f), Name: fmt.Sprintf("c%06d", i), Mode: 0o644, Excl: true, NewIno: ino},
			wire2.Req{Op: wire2.OPublish, Ino: ino, Size: 2*wire2.ChunkSize + 100, Chunks: chunks})
	}
	bi := 0
	for i := 0; i < nRen; i, f, bi = i+1, f+1, bi+1 {
		ops = append(ops, wire2.Req{Op: wire2.ORename, Parent: bd, Name: fmt.Sprintf("b%06d", bi), Parent2: dir(f), Name2: fmt.Sprintf("r%06d", i)})
	}
	for i := 0; i < nDel; i, bi = i+1, bi+1 {
		ops = append(ops, wire2.Req{Op: wire2.OUnlink, Parent: bd, Name: fmt.Sprintf("b%06d", bi)})
	}
	for i := 0; i < nMod; i, bi = i+1, bi+1 {
		ops = append(ops, wire2.Req{Op: wire2.OPublish, Ino: baseIno[bi], Size: 8, Data: []byte("modified")})
	}
	run(k, root, ops)
	return p, child
}

// TestLandScale: SFS_LANDSCALE=1000,10000 (sizes) [SFS_LANDMIX=1]: check and
// apply times of a land of that many changes (profile with SFS_LANDPROF=1).
func TestLandScale(t *testing.T) {
	spec := os.Getenv("SFS_LANDSCALE")
	if spec == "" {
		t.Skip("SFS_LANDSCALE not set")
	}
	mix := os.Getenv("SFS_LANDMIX") != ""
	e := newEnv(t, nil)
	for i, s := range strings.Split(spec, ",") {
		n, _ := strconv.Atoi(s)
		vol := fmt.Sprintf("ls%d-%d", n, i)
		t0 := time.Now()
		p, child := landScale(t, e, vol, n, mix)
		setup := time.Since(t0)
		t0 = time.Now()
		ck := p.landOp(child, wire2.LandCheck, "")
		tc := time.Since(t0)
		t0 = time.Now()
		ap := p.landOp(child, wire2.LandApply, "")
		ta := time.Since(t0)
		if ap.Errno != 0 {
			t.Fatalf("apply %d: %d %s", n, ap.Errno, ap.Detail)
		}
		t.Logf("LANDSCALE n=%d mix=%v setup=%v changes=%d check=%v apply=%v txns=%d applied=%d conflicts=%d",
			n, mix, setup.Round(time.Millisecond), ck.Land.ChildChanges, tc.Round(time.Millisecond), ta.Round(time.Millisecond),
			ap.Land.Txns, ap.Land.Applied, len(ck.Conflicts))
	}
}
