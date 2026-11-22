package dedupe

import (
	"bytes"
	"math/rand"
	"testing"
)

func TestEncodeFastRoundTrip(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	for _, n := range []int{0, 1, 3, 4, 100, 700, 2000, 8192} {
		for _, kind := range []int{0, 1, 2} {
			b := make([]byte, n)
			switch kind {
			case 0:
				r.Read(b)
			case 1:
				for i := range b {
					b[i] = "abcdefgh  \n"[r.Intn(11)]
				}
			case 2:
				copy(b, Magic[:])
			}
			got, err := Verify(shaHex(b), EncodeFast(b))
			if err != nil || !bytes.Equal(got, b) {
				t.Fatalf("n=%d kind=%d: %v", n, kind, err)
			}
		}
	}
}

func BenchmarkEncodeSmall(b *testing.B) {
	r := rand.New(rand.NewSource(1))
	raw := make([]byte, 1100)
	for i := range raw {
		raw[i] = "func main() { x := 1 }\n\t"[r.Intn(24)]
	}
	b.Run("default", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			Encode(raw)
		}
	})
	b.Run("fast", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			EncodeFast(raw)
		}
	})
}
