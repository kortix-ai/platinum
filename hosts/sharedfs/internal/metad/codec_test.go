package metad

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func TestInodeCodec(t *testing.T) {
	for _, in := range []*wire2.Inode{
		{Ino: 1, Type: "d", Mode: 0o755, Mtime: 5, Ctime: 6, Nlink: 2},
		{Ino: 1 << 40, Type: "f", Mode: 0o644, Uid: 1000, Gid: 1000, Size: 3, Mtime: -1, Ctime: 1e18, Nlink: 1, Ver: 9, Inline: []byte("abc")},
		{Ino: 7, Type: "f", Size: 5 << 20, Ver: 2, NChunks: 5},
		{Ino: 8, Type: "l", Mode: 0o777, Size: 4, Target: "a/b\x00c", Nlink: 1},
	} {
		got, err := decInode(encInode(in))
		if err != nil || !reflect.DeepEqual(got, in) {
			t.Fatalf("round trip %+v -> %+v %v", in, got, err)
		}
	}
	if _, err := decInode([]byte{inodeV1, 0x80}); err == nil {
		t.Fatal("truncated record decoded")
	}
	old := []byte(`{"ino":3,"y":"f","m":420,"u":0,"g":0,"s":2,"mt":1,"ct":1,"nl":1,"v":2,"nc":0,"il":"aGk="}`)
	if in, err := decInode(old); err != nil || string(in.Inline) != "hi" || in.Ino != 3 {
		t.Fatalf("json record: %+v %v", in, err)
	}
}

func TestEventCodec(t *testing.T) {
	in := &wire2.Inode{Ino: 9, Type: "f", Mode: 0o644, Size: 2, Ver: 2, Nlink: 1, Inline: []byte("hi")}
	evs := []*wire2.Event{
		{Kind: wire2.EvCreate, By: "c1", Epoch: "e1", Parent: 1, Name: "a", Ino: 9, Inode: in, WallNs: 123},
		{Kind: wire2.EvRename, By: "c1", Epoch: "e1", Parent: 1, Name: "a", Parent2: 2, Name2: "b", Ino: 9, Ino2: 4, Flags: 2, Batch: true},
		{Kind: wire2.EvPublish, By: "c2", Epoch: "e2", Ino: 9, Inode: in, Prev: 1, Overwrote: "c1"},
		{Kind: "future-kind", By: "c1", Epoch: "e1", Ino: 3},
	}
	got, err := decLogValue(encEvents(evs))
	if err != nil || len(got) != len(evs) {
		t.Fatalf("decode: %v %d", err, len(got))
	}
	for i := range evs {
		if !reflect.DeepEqual(got[i], *evs[i]) {
			t.Fatalf("event %d: %+v != %+v", i, got[i], *evs[i])
		}
	}
	if _, err := decLogValue(encEvents(evs)[:20]); err == nil {
		t.Fatal("truncated row decoded")
	}
	old, _ := json.Marshal(evs)
	if got, err := decLogValue(old); err != nil || len(got) != 4 || got[2].Overwrote != "c1" {
		t.Fatalf("json row: %v", err)
	}
}

func TestNoHistoryVolume(t *testing.T) {
	e := newEnv(t, nil)
	v, _, err := e.s.volumeOpt("nh", true, true)
	if err != nil {
		t.Fatal(err)
	}
	r := v.Do("c", "e", &wire2.Req{ID: 1, Op: wire2.OCreate, Parent: wire2.RootIno, Name: "a", Excl: true, Size: 2, Data: []byte("hi")})
	if r.Errno != 0 {
		t.Fatalf("create: %+v", r)
	}
	if r := v.Do("c", "e", &wire2.Req{ID: 2, Op: wire2.ORename, Parent: wire2.RootIno, Name: "a", Parent2: wire2.RootIno, Name2: "b"}); r.Errno != 0 {
		t.Fatalf("rename: %+v", r)
	}
	n := 0
	e.kv.Read(func(tx Tx) (any, error) {
		for _, h := range []string{"ih", "dh", "pah"} {
			b, en := prefixRange(cat(v.k.p, pack(h)))
			n += len(mustRange(tx.GetRange(b, en, 0)))
		}
		return nil, nil
	})
	if n != 0 {
		t.Fatalf("%d history rows on a no-history volume", n)
	}
	if f := v.DoL("c", "e", nil, &wire2.ReqL{Req: wire2.Req{ID: 3, Op: wire2.OFork, Name2: "nh-kid"}}); f.Errno == 0 {
		t.Fatal("fork of a no-history volume succeeded")
	}
	if r := v.Do("c", "e", &wire2.Req{ID: 4, Op: wire2.OLookup, Parent: wire2.RootIno, Name: "b"}); r.Errno != 0 || string(r.Inode.Inline) != "hi" {
		t.Fatalf("lookup: %+v", r)
	}
}

// The binary inode record ends in the inline bytes (exact length) with an
// optional 32-byte C1 trailer (small deduped files). Records written before
// the trailer existed, records with both inline bytes and C1, and records of
// every inode type (incl. mknod fifo/socket) must round-trip, and a record
// whose tail is neither the inline length nor inline + 32 is rejected.
func TestInodeCodecTrailers(t *testing.T) {
	c1 := strings.Repeat("ab", 32)
	cases := []wire2.Inode{
		{Ino: 7, Type: "f", Mode: 0o644, Nlink: 1, Ver: 3, Size: 5, Inline: []byte("hello")}, // pre-C1 layout
		{Ino: 8, Type: "f", Mode: 0o644, Nlink: 1, Ver: 2, Size: 900, NChunks: 1, C1: c1},
		{Ino: 9, Type: "f", Mode: 0o644, Nlink: 1, Ver: 2, Size: 3, Inline: []byte("abc"), C1: c1},
		{Ino: 10, Type: "p", Mode: 0o600, Nlink: 1},
		{Ino: 11, Type: "s", Mode: 0o600, Nlink: 1},
		{Ino: 12, Type: "l", Mode: 0o777, Nlink: 1, Target: "x/y"},
	}
	for _, in := range cases {
		b := encInode(&in)
		got, err := decInode(b)
		if err != nil || got.Ino != in.Ino || got.Type != in.Type || got.C1 != in.C1 || string(got.Inline) != string(in.Inline) || got.Target != in.Target {
			t.Fatalf("round trip %+v -> %+v %v", in, got, err)
		}
	}
	// the pre-C1 encoding of a record is byte-identical to today's without C1
	old := encInode(&cases[0])
	if got, err := decInode(append(append([]byte(nil), old...), 1, 2, 3)); err == nil {
		t.Fatalf("a record with a 3-byte tail decoded: %+v", got)
	}
}

// A record with a writer (V2) round-trips every field; one without stays V1.
func TestInodeWriterRecord(t *testing.T) {
	c1 := strings.Repeat("ab", 32)
	for _, in := range []wire2.Inode{
		{Ino: 7, Type: "f", Mode: 0o644, Size: 3, Ver: 2, Inline: []byte("abc"), Writer: "host/m"},
		{Ino: 8, Type: "f", Size: 900, Ver: 2, NChunks: 1, C1: c1, Writer: "h/x"},
		{Ino: 9, Type: "f", Size: 900, Ver: 3, NChunks: 1, C1: c1},
		{Ino: 10, Type: "l", Target: "t", Writer: "w"},
	} {
		b := encInode(&in)
		if (in.Writer == "") != (b[0] == inodeV1) {
			t.Fatalf("ino %d: tag %x", in.Ino, b[0])
		}
		out, err := decInode(b)
		if err != nil || !reflect.DeepEqual(*out, in) {
			t.Fatalf("ino %d: %+v %v", in.Ino, out, err)
		}
		ev := encEvents([]*wire2.Event{{Kind: wire2.EvPublish, Ino: in.Ino, Inode: &in}})
		es, err := decLogValue(ev)
		if err != nil || es[0].Inode.Writer != "" || es[0].Inode.C1 != in.C1 {
			t.Fatalf("event ino %d: %+v %v", in.Ino, es, err)
		}
	}
}
