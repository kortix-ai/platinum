package fileapi

import (
	"bytes"
	"fmt"
	"io/fs"
	"net/url"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The writer stays open while requests keep coming; what it wrote must not
// stay in its cache (a long copy filled the store's disk that way).
func TestPutDoesNotKeepWhatItWrote(t *testing.T) {
	r := newRig(t)
	files := map[string][]byte{}
	for i := 0; i < 6; i++ {
		b := bytes.Repeat([]byte{byte('a' + i)}, 3*wire2.ChunkSize+17)
		p := fmt.Sprintf("/d/f%d.bin", i)
		files[p] = b
		if x := r.put("v1", p, b, nil); x.status/100 != 2 {
			t.Fatalf("put %s: %d %s", p, x.status, x.body)
		}
	}
	var cached int64
	filepath.WalkDir(filepath.Join(r.api.cfg.Cache, "v1", "data"), func(_ string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if fi, err := d.Info(); err == nil {
				cached += fi.Size()
			}
		}
		return nil
	})
	if cached > wire2.ChunkSize {
		t.Fatalf("the writer's cache holds %d bytes after its puts were published", cached)
	}
	files["/d/f2.bin"] = []byte("rewritten")
	if x := r.put("v1", "/d/f2.bin", files["/d/f2.bin"], nil); x.status/100 != 2 {
		t.Fatalf("rewrite: %d", x.status)
	}
	for p, b := range files {
		if got := r.do("GET", "v1", "read", url.Values{"path": {p}}, nil); !bytes.Equal(got.body, b) {
			t.Fatalf("read %s: %d bytes, want %d", p, len(got.body), len(b))
		}
	}
}
