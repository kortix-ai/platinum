package wire

import (
	"encoding/json"
	"math"
	"testing"
)

// Inline lengths come from the peer: a pair whose sum overflows int must be
// refused, not wrap the bounds check negative and panic on the slice.
func TestDecodeInlineRejectsOverflow(t *testing.T) {
	pl := []byte{1, 2, 3}
	for _, lens := range [][]int{{1, math.MaxInt64}, {2, math.MaxInt64 - 1}, {4}, {-1}} {
		ops := make([]Op, len(lens))
		es := make([]Entry, len(lens))
		for i, n := range lens {
			ops[i].InlineLen, es[i].InlineLen = n, n
		}
		sj, _ := json.Marshal(Submit{Ops: ops})
		ej, _ := json.Marshal(Entries{Entries: es})
		func() {
			defer func() {
				if p := recover(); p != nil {
					t.Fatalf("lengths %v: decode panicked: %v", lens, p)
				}
			}()
			if _, err := DecodeSubmit(sj, pl); err == nil {
				t.Fatalf("submit lengths %v over %d bytes: accepted", lens, len(pl))
			}
			if _, err := DecodeEntries(ej, pl); err == nil {
				t.Fatalf("entries lengths %v over %d bytes: accepted", lens, len(pl))
			}
		}()
	}
	sj, _ := json.Marshal(Submit{Ops: []Op{{InlineLen: 2}, {InlineLen: 1}}})
	s, err := DecodeSubmit(sj, pl)
	if err != nil || string(s.Ops[0].Inline) != "\x01\x02" || string(s.Ops[1].Inline) != "\x03" {
		t.Fatalf("exact fit: %v %v", s, err)
	}
}
