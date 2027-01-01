package metad

import (
	"encoding/json"
	"math/rand"
	"reflect"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// decodeReqL = json.Unmarshal, on what clients send and on odd input.
func TestDecodeReqLMatchesJSON(t *testing.T) {
	r := rand.New(rand.NewSource(5))
	names := []string{"a", "f047.txt", "ünï", "q\"x", "<&>", "tab\t", "x\\y"}
	op := func() wire2.Req {
		q := wire2.Req{ID: r.Uint64(), Op: []string{"create", "unlink", "link", "setattr", "publish"}[r.Intn(5)],
			Parent: uint64(r.Intn(1 << 30)), Name: names[r.Intn(len(names))], NewIno: r.Uint64() >> 1,
			Mode: r.Uint32(), Mtime: r.Int63() - r.Int63(), WallNs: r.Int63(), DataLen: r.Intn(900), Size: int64(r.Intn(900)),
			Excl: r.Intn(2) == 0, Set: uint32(r.Intn(31)), Dl: r.Int63()}
		if r.Intn(3) == 0 {
			q.Chunks = []string{"ab", ""}
		}
		return q
	}
	for n := 0; n < 500; n++ {
		in := wire2.ReqL{Req: wire2.Req{ID: r.Uint64(), Op: wire2.OBatch}, Lease: uint64(r.Intn(1 << 20)), Gen: 3}
		if r.Intn(4) == 0 {
			in.SCid, in.SEp, in.SOid = "h/g", "ep", 9
		}
		for i := r.Intn(30); i > 0; i-- {
			in.Ops = append(in.Ops, op())
		}
		js, _ := json.Marshal(in)
		var a, b wire2.ReqL
		ea := json.Unmarshal(js, &a)
		eb := decodeReqL(js, &b)
		if (ea == nil) != (eb == nil) || !reflect.DeepEqual(a, b) {
			t.Fatalf("mismatch on %s:\n%+v\n%+v", js, a, b)
		}
	}
	for n := 0; n < 200; n++ { // an open's check (getattr with its read hints)
		in := wire2.ReqL{Req: wire2.Req{ID: r.Uint64(), Op: wire2.OGetattr, Ino: r.Uint64() >> 1, CTO: r.Intn(2) == 0, Dl: r.Int63()}, RB: r.Intn(2) == 0, SO: r.Intn(2) == 0}
		for i := r.Intn(6); i > 0; i-- {
			in.Anc = append(in.Anc, r.Uint64()>>uint(r.Intn(64)))
		}
		if r.Intn(2) == 0 {
			in.HC1 = "be446731854b6bc9b441c68e4bae73f0edee22c33dba65e7f860228cba3c85b3"
		}
		js, _ := json.Marshal(in)
		var a, b wire2.ReqL
		ea := json.Unmarshal(js, &a)
		eb := decodeReqL(js, &b)
		if (ea == nil) != (eb == nil) || !reflect.DeepEqual(a, b) {
			t.Fatalf("mismatch on %s:\n%+v\n%+v", js, a, b)
		}
	}
	for _, js := range []string{`{"anc":[]}`, `{"anc":null}`, `{"anc":[1,-2]}`, `{"anc":[1.5]}`, `{"cto":1}`, `{"rb":true,"cto":false}`,
		`{"id":1,"op":"batch","OPS":[]}`, `{"id":-1}`, `{"id":1.5}`, `{"ops":[{"n":"a\u0041"}]}`,
		`{"ops":null,"c":null}`, `{"x":true,"lm":"a"}`, `{}`, `{"id":1}  `, `{"id":1} x`, `[]`, `{"ops":[{"c":["a","b"]}]}`} {
		var a, b wire2.ReqL
		ea := json.Unmarshal([]byte(js), &a)
		eb := decodeReqL([]byte(js), &b)
		if (ea == nil) != (eb == nil) || (ea == nil && !reflect.DeepEqual(a, b)) {
			t.Fatalf("mismatch on %s:\n%+v %v\n%+v %v", js, a, ea, b, eb)
		}
	}
}

func BenchmarkDecodeBatch(b *testing.B) {
	in := wire2.ReqL{Req: wire2.Req{ID: 1, Op: wire2.OBatch}, Lease: 9, Gen: 1}
	for i := 0; i < 1000; i++ {
		in.Ops = append(in.Ops, wire2.Req{ID: uint64(i), Op: "create", Parent: 1025, Name: "f047.txt", NewIno: uint64(5000 + i), Mode: 0o644, Mtime: 1794554790123456789, WallNs: 1794554790123456789, DataLen: 700, Size: 700})
	}
	js, _ := json.Marshal(in)
	b.Run("json", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			var r wire2.ReqL
			json.Unmarshal(js, &r)
		}
	})
	b.Run("fast", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			var r wire2.ReqL
			decodeReqL(js, &r)
		}
	})
}
