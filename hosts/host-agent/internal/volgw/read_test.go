package volgw

import (
	"bytes"
	"context"
	"errors"
	"io"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func TestReadMixedImageZerosAndFileHoles(t *testing.T) {
	ctx := context.Background()
	store := volimg.NewMemStore()
	g, err := New(Config{Store: store})
	if err != nil {
		t.Fatal(err)
	}
	block := make([]byte, volimg.BlockSize)
	for i := range block {
		block[i] = byte(i%251 + 1)
	}
	sha, _, err := store.Put(ctx, "org", block)
	if err != nil {
		t.Fatal(err)
	}
	image, _ := volimg.NewEmptyMap(4*volimg.BlockSize, volimg.FSInfo{}).With(map[int64]string{1: sha})
	// An allocated file extent can refer to an all-zero image block: the
	// image writer deliberately omits zero blocks from its stored map.
	entry := &volimg.Entry{Path: "mixed", Size: 4 * volimg.BlockSize, Extents: []volimg.Extent{
		{FileOff: 0, ImageOff: 0, Len: 2 * volimg.BlockSize},
		{FileOff: 3 * volimg.BlockSize, ImageOff: 3 * volimg.BlockSize, Len: volimg.BlockSize},
	}}
	want := make([]byte, entry.Size)
	copy(want[volimg.BlockSize:], block)
	cases := []struct {
		name string
		off  int64
		n    int64
	}{
		{"whole mixed file", 0, int64(entry.Size)},
		{"inside zero image block", 17, volimg.BlockSize - 37},
		{"zero to stored block", volimg.BlockSize - 19, 83},
		{"stored block to file hole", 2*volimg.BlockSize - 31, 101},
		{"file hole to zero image block", 3*volimg.BlockSize - 47, 211},
		{"clamped at EOF", 4*volimg.BlockSize - 23, 100},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got bytes.Buffer
			if err := g.Read(ctx, "org", image, entry, tc.off, tc.n, &got); err != nil {
				t.Fatal(err)
			}
			end := min(tc.off+tc.n, int64(entry.Size))
			if !bytes.Equal(got.Bytes(), want[tc.off:end]) {
				t.Fatalf("range [%d,%d): got %d bytes, want exact file contents", tc.off, end, got.Len())
			}
		})
	}
}

type failedReadWriter struct {
	err   error
	calls int
}

func (w *failedReadWriter) Write([]byte) (int, error) {
	w.calls++
	return 0, w.err
}

func TestReadZeroOutputFailureStopsImmediately(t *testing.T) {
	g, err := New(Config{Store: volimg.NewMemStore()})
	if err != nil {
		t.Fatal(err)
	}
	image := volimg.NewEmptyMap(2*volimg.BlockSize, volimg.FSInfo{})
	failure := errors.New("reader disconnected")
	for _, mapped := range []bool{false, true} {
		entry := &volimg.Entry{Path: "zeros", Size: 2 * volimg.BlockSize}
		if mapped {
			entry.Extents = []volimg.Extent{{Len: entry.Size}}
		}
		writer := &failedReadWriter{err: failure}
		if err := g.Read(context.Background(), "org", image, entry, 0, int64(entry.Size), writer); !errors.Is(err, failure) {
			t.Fatalf("mapped=%t: got %v, want original output failure", mapped, err)
		}
		if writer.calls != 1 {
			t.Fatalf("mapped=%t: continued writing after failure (%d calls)", mapped, writer.calls)
		}
	}
}

// Discard isolates allocation/dispatch cost; it does not measure transferred
// bytes, so deliberately do not label this as download throughput.
func BenchmarkReadZeroImage(b *testing.B) {
	g, err := New(Config{Store: volimg.NewMemStore()})
	if err != nil {
		b.Fatal(err)
	}
	for _, size := range []int64{volimg.BlockSize, 64 * volimg.BlockSize} {
		name := "1MiB"
		if size > volimg.BlockSize {
			name = "64MiB"
		}
		image := volimg.NewEmptyMap(size, volimg.FSInfo{})
		for _, mapped := range []bool{false, true} {
			kind := "file-hole"
			entry := &volimg.Entry{Path: "zeros", Size: uint64(size)}
			if mapped {
				kind = "mapped-zero"
				entry.Extents = []volimg.Extent{{Len: entry.Size}}
			}
			b.Run(name+"/"+kind, func(b *testing.B) {
				b.ReportAllocs()
				for i := 0; i < b.N; i++ {
					if err := g.Read(context.Background(), "org", image, entry, 0, size, io.Discard); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
	}
}
