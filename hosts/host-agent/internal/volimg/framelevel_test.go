package volimg

import (
	"bytes"
	"fmt"
	"math/rand"
	"testing"

	"github.com/klauspost/compress/zstd"
)

func TestPackLevelPolicy(t *testing.T) {
	for _, c := range []struct {
		name      string
		full, whl bool
		newBytes  int64
		want      zstd.EncoderLevel
	}{
		{"a full pack of a small write is compressed at the bulk level", true, false, 8 << 20, frameLevelBulk},
		{"the write's tail pack is not", false, false, 8 << 20, frameLevelTail},
		{"a full pack at the budget is still bulk", true, false, bulkBudget, frameLevelBulk},
		{"a full pack past the budget falls back to the tail level", true, false, bulkBudget + 1, frameLevelTail},
		{"a whole-block plan keeps the default level", true, true, 8 << 20, zstd.SpeedDefault},
		{"a whole-block tail keeps the default level", false, true, 8 << 20, zstd.SpeedDefault},
	} {
		if got := packLevel(c.full, c.whl, c.newBytes); got != c.want {
			t.Errorf("%s: level %v, want %v", c.name, got, c.want)
		}
	}
}

// text is compressible the way source and package metadata are: a small
// vocabulary in shuffled order, so a stronger level finds more of it.
func studyText(rng *rand.Rand, n int) []byte {
	words := make([]string, 400)
	for i := range words {
		w := make([]byte, 3+rng.Intn(9))
		for j := range w {
			w[j] = byte('a' + rng.Intn(26))
		}
		words[i] = string(w)
	}
	var b bytes.Buffer
	for b.Len() < n {
		b.WriteString(words[rng.Intn(len(words))])
		if rng.Intn(7) == 0 {
			fmt.Fprintf(&b, "(%d);\n", rng.Intn(1000))
		} else {
			b.WriteByte(' ')
		}
	}
	return b.Bytes()[:n]
}

// A pack compressed at any level is read by the one reader: every chunk is
// found by its ref and decodes to its bytes, and the bulk level stores less.
func TestFinishAtLevelsRoundTrip(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	var chunks [][]byte
	for i := 0; i < 40; i++ {
		chunks = append(chunks, studyText(rng, 8<<10+rng.Intn(48<<10)))
	}
	random := make([]byte, 64<<10)
	rng.Read(random)
	chunks = append(chunks, random)

	size := map[zstd.EncoderLevel]int{}
	for _, level := range []zstd.EncoderLevel{frameLevelTail, frameLevelBulk} {
		pb := NewPackBuilder()
		for _, c := range chunks {
			pb.Add(Sum(c), c)
		}
		body, sha, refs := pb.FinishAt(level)
		size[level] = len(body)
		if len(refs) != len(chunks) {
			t.Fatalf("level %v: %d refs for %d chunks", level, len(refs), len(chunks))
		}
		for i, r := range refs {
			if r.Pack != sha {
				t.Fatalf("level %v: chunk %d names pack %s, not %s", level, i, r.Pack, sha)
			}
			frame, err := DecodeFrame(r, body[r.Off:r.Off+uint64(r.Stored)])
			if err != nil {
				t.Fatalf("level %v: frame of chunk %d: %v", level, i, err)
			}
			got, err := ChunkOf(r, frame)
			if err != nil || !bytes.Equal(got, chunks[i]) {
				t.Fatalf("level %v: chunk %d did not round-trip (%v)", level, i, err)
			}
		}
		fromFooter, err := DecodePackFooter(body)
		if err != nil || len(fromFooter) != len(chunks) {
			t.Fatalf("level %v: footer lists %d chunks (%v)", level, len(fromFooter), err)
		}
	}
	if size[frameLevelBulk] >= size[frameLevelTail] {
		t.Fatalf("stored bytes: tail level %d, bulk level %d: the bulk level must store less", size[frameLevelTail], size[frameLevelBulk])
	}
	t.Logf("pack bytes: tail level %d, bulk level %d (%.1f%%)", size[frameLevelTail], size[frameLevelBulk], 100*float64(size[frameLevelBulk])/float64(size[frameLevelTail]))
}
