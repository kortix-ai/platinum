package volgw

import (
	"bytes"
	"context"
	"errors"
	"io"
	"sync/atomic"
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

type sparseReadStore struct {
	*volimg.MemStore
	gets atomic.Int64
}

func (s *sparseReadStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.gets.Add(1)
	return s.MemStore.Get(ctx, org, sha)
}

func sparseReadCase(t testing.TB, blockNumber int64, fragments int) (*Gateway, *volimg.ImageMap, *volimg.Entry, []byte, *sparseReadStore) {
	t.Helper()
	store := &sparseReadStore{MemStore: volimg.NewMemStore()}
	g, err := New(Config{Store: store})
	if err != nil {
		t.Fatal(err)
	}
	block := make([]byte, volimg.BlockSize)
	for i := range block {
		block[i] = byte(i%251 + 1)
	}
	sha, _, err := store.Put(context.Background(), "org", block)
	if err != nil {
		t.Fatal(err)
	}
	image, _ := volimg.NewEmptyMap((blockNumber+1)*volimg.BlockSize, volimg.FSInfo{}).With(map[int64]string{blockNumber: sha})
	const fragment = 4096
	entry := &volimg.Entry{Path: "fragmented", Size: uint64(fragments * 2 * fragment)}
	want := make([]byte, entry.Size)
	for i := 0; i < fragments; i++ {
		fileOff := uint64(i * 2 * fragment)
		imageOff := uint64(i * fragment)
		entry.Extents = append(entry.Extents, volimg.Extent{
			FileOff: fileOff, ImageOff: uint64(blockNumber)*volimg.BlockSize + imageOff, Len: fragment,
		})
		copy(want[fileOff:fileOff+fragment], block[imageOff:imageOff+fragment])
	}
	return g, image, entry, want, store
}

func TestReadRetainsImageBlockAcrossFileHoles(t *testing.T) {
	for _, location := range []struct {
		name  string
		block int64
	}{{"block-zero", 0}, {"block-two", 2}} {
		t.Run(location.name, func(t *testing.T) {
			g, image, entry, want, store := sparseReadCase(t, location.block, 256)
			// The ext4 probe of a first read reads block 0 once per image
			// (kept by its sha): done here, so the counts are the read's own.
			if _, err := volimg.ImageExt4Unsupported(context.Background(), store, "org", image); err != nil {
				t.Fatal(err)
			}
			for _, tc := range []struct {
				name string
				off  int64
				n    int64
				gets int64
			}{
				{"whole sparse file", 0, int64(entry.Size), 1},
				{"data hole data", 4080, 4096 + 32, 1},
				{"hole only", 4096, 4096, 0},
				{"last data through EOF", int64(entry.Size) - 8192 + 11, 8192, 1},
			} {
				t.Run(tc.name, func(t *testing.T) {
					store.gets.Store(0)
					var got bytes.Buffer
					if err := g.Read(context.Background(), "org", image, entry, tc.off, tc.n, &got); err != nil {
						t.Fatal(err)
					}
					end := min(tc.off+tc.n, int64(entry.Size))
					if !bytes.Equal(got.Bytes(), want[tc.off:end]) {
						t.Fatalf("range [%d,%d) differs from sparse file contents", tc.off, end)
					}
					if gets := store.gets.Load(); gets != tc.gets {
						t.Fatalf("range [%d,%d): fetched the same immutable block %d times, want %d", tc.off, end, gets, tc.gets)
					}
				})
			}
		})
	}
}

// The discard writer isolates read dispatch and object-fetch amplification,
// not download throughput. File contents are checked by the tests above.
func BenchmarkReadSparseImageBlock(b *testing.B) {
	for _, tc := range []struct {
		name      string
		fragments int
	}{{"1-fragment", 1}, {"64-fragments", 64}, {"256-fragments", 256}} {
		b.Run(tc.name, func(b *testing.B) {
			g, image, entry, _, store := sparseReadCase(b, 2, tc.fragments)
			store.gets.Store(0)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if err := g.Read(context.Background(), "org", image, entry, 0, int64(entry.Size), io.Discard); err != nil {
					b.Fatal(err)
				}
			}
			b.StopTimer()
			b.ReportMetric(float64(store.gets.Load())/float64(b.N), "block-get/op")
		})
	}
}
