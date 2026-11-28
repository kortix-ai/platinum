package wire2

import (
	"math"
	"testing"
)

// A batch's nested data lengths come from the client. Lengths whose sum
// overflows int (1 then MaxInt64) passed the bounds check (off+n wrapped
// negative) and the slice panicked in metad's connection reader, which has
// no recover: one frame took the whole process down.
func TestDecodeBatchRejectsOverflow(t *testing.T) {
	pl := []byte{1, 2, 3}
	for _, lens := range [][]int{
		{1, math.MaxInt64},
		{2, math.MaxInt64 - 1},
		{math.MaxInt64},
		{3, 1},
		{-1},
		{1, -1},
	} {
		r := &ReqL{}
		for _, n := range lens {
			r.Ops = append(r.Ops, Req{DataLen: n})
		}
		func() {
			defer func() {
				if p := recover(); p != nil {
					t.Fatalf("lengths %v: DecodeBatch panicked: %v", lens, p)
				}
			}()
			if DecodeBatch(r, pl) {
				t.Fatalf("lengths %v over a %d-byte payload: accepted", lens, len(pl))
			}
		}()
	}
	// what EncodeBatch produces still decodes, exactly
	r := &ReqL{Ops: []Req{{Data: []byte("ab")}, {}, {Data: []byte("c")}}}
	got := &ReqL{Ops: make([]Req, 3)}
	pl = EncodeBatch(r)
	for i := range r.Ops {
		got.Ops[i].DataLen = r.Ops[i].DataLen
	}
	if !DecodeBatch(got, pl) || string(got.Ops[0].Data) != "ab" || got.Ops[1].Data != nil || string(got.Ops[2].Data) != "c" {
		t.Fatalf("round trip: %q %q %q", got.Ops[0].Data, got.Ops[1].Data, got.Ops[2].Data)
	}
}
