package wire2

import (
	"bytes"
	"testing"
)

func TestDeltaRoundTrip(t *testing.T) {
	base := bytes.Repeat([]byte("b"), 1000)
	for _, tc := range []struct {
		name  string
		n     int
		spans [][2]int64
	}{
		{"overwrite", 1000, [][2]int64{{10, 20}, {500, 501}}},
		{"grow", 1500, [][2]int64{{1000, 1200}}}, // [1200, 1500) zero
		{"shrink", 300, [][2]int64{{0, 4}}},
		{"none", 1000, nil},
	} {
		want := make([]byte, tc.n)
		copy(want, base)
		for i := range want {
			if i >= len(base) {
				want[i] = 0
			}
		}
		for _, s := range tc.spans {
			for i := s[0]; i < s[1]; i++ {
				want[i] = byte('x' + i%3)
			}
		}
		got, err := ApplyDelta(base, EncodeDelta(want, tc.spans))
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s: %v", tc.name, err)
		}
	}
	if string(base) != string(bytes.Repeat([]byte("b"), 1000)) {
		t.Fatal("base changed")
	}
	raw := make([]byte, 100)
	d := EncodeDelta(raw, [][2]int64{{10, 20}})
	for _, bad := range [][]byte{d[:len(d)-1], append(append([]byte{}, d...), 0), d[:11], []byte("nope nope nope")} {
		if _, err := ApplyDelta(base, bad); err == nil {
			t.Fatalf("accepted a bad delta %q", bad)
		}
	}
	over := append([]byte{}, d...)
	over[12] = 95 // span at 95 of length 10 reaches past 100
	if _, err := ApplyDelta(base, over); err == nil {
		t.Fatal("accepted a span past the chunk")
	}
}
