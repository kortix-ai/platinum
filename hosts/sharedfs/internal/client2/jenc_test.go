package client2

import (
	"encoding/json"
	"math/rand"
	"reflect"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func TestJlineEncoderMatchesEncodingJSON(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	names := []string{"", "f001.txt", "a b", "q\"x", "<&>", "\x01ctl", "üñí", "\xff\xfe", "back\\slash"}
	for i := 0; i < 20000; i++ {
		op := wire2.Req{ID: uint64(r.Intn(3)) * uint64(r.Int63()), Op: []string{wire2.OCreate, wire2.OSetattr, wire2.OPublish, wire2.OUnlink}[r.Intn(4)],
			Ino: uint64(r.Intn(2)) * uint64(r.Int63()), Parent: uint64(r.Intn(2)) * 1024, Name: names[r.Intn(len(names))],
			Parent2: uint64(r.Intn(2)) * 7, Name2: names[r.Intn(len(names))], NewIno: uint64(r.Intn(2)) * 99, Mode: uint32(r.Intn(2)) * 0o644,
			Uid: uint32(r.Intn(2)) * 1000, Gid: uint32(r.Intn(2)) * 1000, Excl: r.Intn(2) == 0, Flags: uint32(r.Intn(2)), Set: uint32(r.Intn(16)),
			Size: int64(r.Intn(3)-1) * r.Int63n(1<<40), Mtime: int64(r.Intn(3)-1) * r.Int63(), Target: names[r.Intn(len(names))],
			BaseVer: uint64(r.Intn(2)) * 5, IfIno: uint64(r.Intn(2)) * 8, Ver: uint64(r.Intn(2)) * 6, Cursor: names[r.Intn(len(names))], From: r.Intn(3) - 1, Limit: r.Intn(2),
			WallNs: int64(r.Intn(2)) * r.Int63(), DataLen: r.Intn(2) * 10, Dl: int64(r.Intn(2)) * r.Int63()}
		if r.Intn(3) == 0 {
			op.Chunks = []string{"abc", names[r.Intn(len(names))]}
		}
		v := jline{S: uint64(r.Intn(2)) * uint64(r.Intn(1000)), Op: &op, C: uint64(r.Intn(2)) * 3}
		if r.Intn(2) == 0 {
			v.D = make([]byte, r.Intn(3000))
			r.Read(v.D)
		}
		if r.Intn(10) == 0 {
			v.Op = nil
		}
		if r.Intn(20) == 0 {
			v.X = []uint64{1, 2}
		}
		got, err := appendJline(nil, &v)
		if err != nil {
			t.Fatal(err)
		}
		want, _ := json.Marshal(&v)
		var a, b jline
		if err := json.Unmarshal(got, &a); err != nil {
			t.Fatalf("decode %s: %v", got, err)
		}
		json.Unmarshal(want, &b)
		if !reflect.DeepEqual(a, b) {
			t.Fatalf("mismatch:\n got %s\nwant %s", got, want)
		}
		if plainReq(&op) && v.X == nil && string(got) != string(want) {
			t.Fatalf("bytes differ:\n got %s\nwant %s", got, want)
		}
	}
}

func BenchmarkJlineEncode(b *testing.B) {
	op := wire2.Req{Op: wire2.OCreate, Parent: 1025, Name: "f001.txt", NewIno: 77777, Mode: 0o644, Uid: 0, Gid: 0, Size: 1200, Mtime: 1731470000000000000, WallNs: 1731470000000000000}
	v := jline{S: 12345, Op: &op, D: make([]byte, 1200)}
	b.Run("fast", func(b *testing.B) {
		var buf []byte
		for i := 0; i < b.N; i++ {
			buf, _ = appendJline(buf[:0], &v)
		}
	})
	b.Run("json", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			json.Marshal(&v)
		}
	})
}
