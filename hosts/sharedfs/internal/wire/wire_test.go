package wire

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"runtime"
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

// A frame from a peer that has not authenticated is held as it arrives:
// four bytes announcing MaxFrame made ReadFrame allocate 256 MiB at once,
// per connection, before anything was verified.
func TestReadFrameUnverifiedHoldsWhatArrives(t *testing.T) {
	src := make([]byte, 4+5+100)
	binary.BigEndian.PutUint32(src, MaxFrame)
	src[4], src[8] = 1, 2
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	_, _, _, err := ReadFrameUnverified(bytes.NewReader(src))
	runtime.ReadMemStats(&after)
	if err != io.ErrUnexpectedEOF {
		t.Fatalf("a frame cut short: %v, want ErrUnexpectedEOF", err)
	}
	if got := after.TotalAlloc - before.TotalAlloc; got > 1<<20 {
		t.Fatalf("%d bytes announced, %d arrived: %d bytes allocated", MaxFrame, len(src), got)
	}
	// whole frames read as ReadFrame reads them, and nothing past each
	var b bytes.Buffer
	WriteFrame(&b, 3, map[string]int{"a": 1}, []byte("payload"))
	WriteFrame(&b, 4, map[string]int{"b": 2})
	typ, js, pl, err := ReadFrameUnverified(&b)
	if err != nil || typ != 3 || string(js) != `{"a":1}` || string(pl) != "payload" {
		t.Fatalf("frame 1: %d %s %q %v", typ, js, pl, err)
	}
	typ, js, pl, err = ReadFrame(&b)
	if err != nil || typ != 4 || string(js) != `{"b":2}` || len(pl) != 0 {
		t.Fatalf("frame 2: %d %s %q %v", typ, js, pl, err)
	}
}
