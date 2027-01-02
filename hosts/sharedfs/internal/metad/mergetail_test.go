package metad

import (
	"bytes"
	"encoding/binary"
	"math/rand"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// both is a merge publish of p at off, and of tail behind everything.
func both(ino uint64, off int64, p, tail []byte) wire2.Req {
	at := off % wire2.ChunkSize
	return wire2.Req{Op: wire2.OPublish, Ino: ino, Mtime: 1, Merge: true, Size: off + int64(len(p)), Tail: int64(len(tail)),
		Patch: []wire2.PatchEnt{{I: int(off / wire2.ChunkSize), M: true, R: []int64{at, at + int64(len(p))}}}, Data: append(p[:len(p):len(p)], tail...)}
}

// Appended bytes in a merge publish go behind the version current at commit, also
// when that is a shorter one than the client knew, or in the inode.
func TestMergePublishAppends(t *testing.T) {
	for _, c := range []struct {
		name string
		size int   // the file before
		off  int64 // 40 bytes are written here
		tail int
	}{
		{"into the last piece", 20000, 100, 100},
		{"over the end of a piece", wire2.ChunkSize - 30, 100, 100},
		{"behind a whole piece", wire2.ChunkSize, 100, appendChunkMax},
		{"in another piece than the write", 2*wire2.ChunkSize + 500, 100, 100},
		{"behind a write into the last piece", 2*wire2.ChunkSize + 500, 2*wire2.ChunkSize + 400, 100},
		{"behind a write past the end", 20000, wire2.ChunkSize + 5, 100},
		{"behind a write that ends with its piece", 20000, wire2.ChunkSize - 40, 100},
		{"to a file in the inode", 3000, 100, 100},
		{"to an empty file", 0, 50, 100},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := newEnv(t, nil)
			a := e.dial("mv", "a", false, "")
			ino := a.ok(create(root, "f")).Inode.Ino
			want := randChunk(c.size)
			pub := wire2.Req{Op: wire2.OPublish, Ino: ino, Size: int64(c.size), Mtime: 1}
			if c.size <= wire2.InlineMax {
				pub.Data = want
			} else {
				for at := 0; at < c.size; at += wire2.ChunkSize {
					b := want[at:min(at+wire2.ChunkSize, c.size)]
					putChunk(t, e.http, b)
					pub.Chunks = append(pub.Chunks, shaHex(b))
				}
			}
			a.ok(pub)
			p, tail := randChunk(40), randChunk(c.tail)
			want = append(want, make([]byte, max(0, int(c.off)+40-len(want)))...)
			copy(want[c.off:], p)
			r := a.ok(both(ino, c.off, p, tail))
			if r.Off != int64(len(want)) {
				t.Errorf("the answer says %d, want %d", r.Off, len(want))
			}
			want = append(want, tail...)
			if in, got := fileBytes(t, e, a, ino); !bytes.Equal(got, want) || in.Ver != r.Inode.Ver {
				t.Errorf("version %d with %d bytes, want version %d with %d others", in.Ver, len(got), r.Inode.Ver, len(want))
			}
		})
	}
}

// What makes no sense is refused, and nothing is done.
func TestMergePublishAppendsRefused(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("mv", "a", false, "")
	ino := a.ok(create(root, "f")).Inode.Ino
	b := randChunk(20000)
	putChunk(t, e.http, b)
	ver := a.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: 20000, Chunks: []string{shaHex(b)}}).Inode.Ver
	for what, change := range map[string]func(*wire2.Req){
		"more than there is":        func(r *wire2.Req) { r.Tail = int64(len(r.Data)) + 1 },
		"less than nothing":         func(r *wire2.Req) { r.Tail = -1 },
		"more than an append takes": func(r *wire2.Req) { r.Tail = appendChunkMax + 1; r.Data = make([]byte, 40+r.Tail) },
		"bytes of the ranges":       func(r *wire2.Req) { r.Tail++ },
		"bytes that nobody claims":  func(r *wire2.Req) { r.Tail-- },
		"into a piece sent whole":   func(r *wire2.Req) { r.Patch = []wire2.PatchEnt{{S: shaHex(b)}}; r.Data = r.Data[40:] },
	} {
		r := both(ino, 100, randChunk(40), randChunk(100))
		change(&r)
		if got := a.do(r); got.Errno != wire2.EINVAL {
			t.Errorf("%s: errno %d %s", what, got.Errno, got.Detail)
		}
	}
	if in, got := fileBytes(t, e, a, ino); in.Ver != ver || !bytes.Equal(got, b) {
		t.Errorf("the file is version %d, want %d", in.Ver, ver)
	}
}

// Two clients send a write and appended bytes at once, and these fill the file's last
// piece. What the second one's look ahead at it has made is not for the place where
// its bytes go in the end.
func TestMergePublishAppendsBothAtOnce(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("mv", "a", false, "")
	ino := a.ok(create(root, "f")).Inode.Ino
	want := randChunk(wire2.ChunkSize - 100)
	putChunk(t, e.http, want)
	a.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: int64(len(want)), Chunks: []string{shaHex(want)}})
	v, _, err := e.s.volume("mv", false)
	if err != nil {
		t.Fatal(err)
	}
	var commits []func()
	for k := range 2 {
		p, tail := randChunk(40), randChunk(300)
		q := both(ino, int64(1000*k), p, tail)
		q.ID = 1<<30 + uint64(k)
		mm, release := v.premerge("ahead", "", &q) // as DoAt does, but both look first and then commit
		v.merges.Store(&q, mm)
		commits = append(commits, func() {
			defer func() { v.merges.Delete(&q); release() }()
			if r, _ := v.do("ahead", "", nil, &q); r.Errno != 0 {
				t.Fatalf("errno %d %s", r.Errno, r.Detail)
			}
		})
		copy(want[1000*k:], p)
		want = append(want, tail...)
	}
	for _, commit := range commits {
		commit()
	}
	if _, got := fileBytes(t, e, a, ino); !bytes.Equal(got, want) {
		t.Errorf("the file has %d bytes, want %d others", len(got), len(want))
	}
}

// Its outcome is not known at first, and the client sends it again: it is done
// once, and both answers say the same.
func TestMergePublishAppendsOnce(t *testing.T) {
	e := newEnv(t, nil)
	mkv, ok := e.kv.(*memKV)
	if !ok {
		t.Skip("memKV fault hooks")
	}
	a := e.dial("mv", "a", false, "")
	ino := a.ok(create(root, "f")).Inode.Ino
	want := randChunk(20000)
	putChunk(t, e.http, want)
	a.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: 20000, Chunks: []string{shaHex(want)}})
	p, tail := randChunk(40), randChunk(100)
	q := wire2.ReqL{Req: both(ino, 100, p, tail)}
	q.ID = 1 << 30
	mkv.FailAfterCommit.Store(1)
	first, second := a.sendIDData(q), a.sendIDData(q)
	if first.Errno != 0 || second.Errno != 0 || first.Off != 20000 || second.Off != 20000 || first.Inode.Ver != second.Inode.Ver {
		t.Fatalf("%+v, then %+v", first.Resp, second.Resp)
	}
	copy(want[100:], p)
	if _, got := fileBytes(t, e, a, ino); !bytes.Equal(got, append(want, tail...)) {
		t.Errorf("the file has %d bytes, want %d", len(got), len(want)+100)
	}
}

// Many clients at once: each writes a place of its own in the file's first piece
// and appends a record in the same publish, and some append by themselves. Every
// record is there once and whole, where its answer said, and every place has its
// client's last write.
func TestMergePublishAppendsOfManyWriters(t *testing.T) {
	const writers, per, place = 8, 25, 1000
	e := newEnv(t, nil)
	a := e.dial("mv", "setup", false, "")
	ino := a.ok(create(root, "f")).Inode.Ino
	size := wire2.ChunkSize - 20000 // the records go over the end of the piece
	want := randChunk(size)
	putChunk(t, e.http, want)
	a.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: int64(size), Chunks: []string{shaHex(want)}})
	type rec struct {
		off int64
		b   []byte
	}
	var mu sync.Mutex
	var recs []rec
	var wg sync.WaitGroup
	for w := range writers {
		c := e.dial("mv", string(rune('a'+w)), false, "")
		r := rand.New(rand.NewSource(int64(w)))
		wg.Go(func() {
			for i := range per {
				b := bytes.Repeat([]byte{byte(w + 1)}, 300) // all as long: two of them end alike
				binary.LittleEndian.PutUint32(b, uint32(i))
				var resp *wire2.Resp
				if r.Intn(4) == 0 {
					resp = c.do(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: b})
				} else {
					p := bytes.Repeat([]byte{byte(i + 1)}, place)
					if resp = c.do(both(ino, int64(w*place), p, b)); resp.Errno == 0 {
						mu.Lock()
						copy(want[w*place:], p)
						mu.Unlock()
					}
				}
				if resp.Errno != 0 {
					t.Errorf("errno %d %s", resp.Errno, resp.Detail)
					return
				}
				mu.Lock()
				recs = append(recs, rec{resp.Off, b})
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	_, got := fileBytes(t, e, a, ino)
	if len(got) != size+300*len(recs) || !bytes.Equal(got[:size], want) {
		t.Fatalf("%d bytes, want %d; the places have their last writes: %v", len(got), size+300*len(recs), bytes.Equal(got[:min(size, len(got))], want))
	}
	for _, r := range recs {
		if !bytes.Equal(got[r.off:r.off+300], r.b) {
			t.Fatalf("no whole record at %d, where the answer said", r.off)
		}
	}
}
