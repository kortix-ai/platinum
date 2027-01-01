package client2

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func newFile(t *testing.T, c *Client, name string) *fileData {
	t.Helper()
	ino, _ := c.allocIno()
	r, errno := c.call(wire2.Req{Op: wire2.OCreate, Parent: 1, Name: name, Mode: 0o644, NewIno: ino})
	if errno != 0 {
		t.Fatalf("create %s: %v", name, errno)
	}
	c.settle(r.Stamp)
	fd, _ := c.file(r.Inode.Ino)
	fd.observe(r.Inode)
	return fd
}

func readIno(t *testing.T, c *Client, ino uint64) ([]byte, error) {
	t.Helper()
	in, errno := c.getattr(ino, true)
	if errno != 0 {
		return nil, errno
	}
	fd, _ := c.file(ino)
	fd.observe(in)
	got := make([]byte, in.Size)
	for off := 0; off < len(got); {
		n, err := fd.read(got[off:], int64(off))
		if err != nil {
			return nil, err
		}
		if n == 0 {
			return nil, fmt.Errorf("short read at %d", off)
		}
		off += n
	}
	return got, nil
}

func textData(n int) []byte {
	var b bytes.Buffer
	for i := 0; b.Len() < n; i++ {
		fmt.Fprintf(&b, "line %d: export function f%d(x) { return x * %d + %q; }\n", i, i%977, i%13, "abcdef"[i%6:])
	}
	return b.Bytes()[:n]
}

func pair(t *testing.T) (*Client, *Client, func(string) *Client, string) {
	dir := t.TempDir()
	a, b, mk := realPair(t, func(c *metad.Config) { c.Chunks = dir })
	return a, b, mk, dir
}

// Compressed chunks round-trip, and a 1 KiB edit in a 10 MiB file re-stores
// one chunk (compressed), not the file.
func TestCompressedRoundTripAndEditRestore(t *testing.T) {
	a, b, _, _ := pair(t)
	data := textData(10 << 20)
	fd := newFile(t, a, "big.js")
	fd.write(data, 0)
	if errno := fd.publish(); errno != 0 {
		t.Fatal(errno)
	}
	sent0 := a.st.bytesSent.Load()
	if sent0 >= int64(len(data))/2 {
		t.Fatalf("sent %d bytes for %d of text: not compressed", sent0, len(data))
	}
	got, err := readIno(t, b, fd.ino)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("read back: %v", err)
	}
	edit := bytes.Repeat([]byte("E"), 1024)
	copy(data[5<<20+100:], edit)
	fd.write(edit, 5<<20+100)
	if errno := fd.publish(); errno != 0 {
		t.Fatal(errno)
	}
	// a merge publish sends the edit's bytes alone (metad stores the
	// chunk); a classic one at most the one chunk it changed
	re := a.st.bytesSent.Load() - sent0
	if re < 0 || re > 1<<20 {
		t.Fatalf("1 KiB edit re-stored %d bytes", re)
	}
	t.Logf("10 MiB text: %d bytes stored first, 1 KiB edit re-stored %d bytes", sent0, re)
	if got, err = readIno(t, b, fd.ino); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("read after edit: %v", err)
	}
}

// A file whose chunks are a pre-codec bare object and a new enveloped one
// reads back; flipping a byte of a stored object is detected on read.
func TestMixedOldNewChunksAndCorruption(t *testing.T) {
	a, b, mk, dir := pair(t)
	old := textData(wire2.ChunkSize)
	h := sha256.Sum256(old)
	oldSha := hex.EncodeToString(h[:])
	os.MkdirAll(filepath.Join(dir, oldSha[:2]), 0o755)
	if err := os.WriteFile(filepath.Join(dir, oldSha[:2], oldSha), old, 0o644); err != nil { // as written before the codec
		t.Fatal(err)
	}
	tail := textData(300 << 10)
	for i := range tail {
		tail[i] ^= 1
	}
	th := sha256.Sum256(tail)
	tailSha := hex.EncodeToString(th[:])
	if err := a.st.putChunk(context.Background(), tailSha, tail); err != nil {
		t.Fatal(err)
	}
	fd := newFile(t, a, "mixed")
	size := int64(len(old) + len(tail))
	if _, errno := a.call(wire2.Req{Op: wire2.OPublish, Ino: fd.ino, Size: size, Chunks: []string{oldSha, tailSha}}); errno != 0 {
		t.Fatal(errno)
	}
	got, err := readIno(t, b, fd.ino)
	if err != nil || !bytes.Equal(got, append(append([]byte{}, old...), tail...)) {
		t.Fatalf("mixed read: %v", err)
	}
	st, _ := os.ReadFile(filepath.Join(dir, tailSha[:2], tailSha))
	if len(st) >= len(tail) {
		t.Fatalf("new chunk stored %d bytes, raw %d", len(st), len(tail))
	}
	st[len(st)/2] ^= 0xff
	os.Chmod(filepath.Join(dir, tailSha[:2], tailSha), 0o644)
	os.WriteFile(filepath.Join(dir, tailSha[:2], tailSha), st, 0o644)
	c := mk("c")
	if _, err := readIno(t, c, fd.ino); err == nil {
		t.Fatal("corrupted chunk was not detected")
	}
}

// Identical small files share one stored blob; a fresh client reads them
// (via the inode's chunk name, no getchunks).
func TestSmallFilesDedupeEndToEnd(t *testing.T) {
	a, _, mk, dir := pair(t)
	body := textData(3000)
	var inos []uint64
	for i := 0; i < 5; i++ {
		fd := newFile(t, a, fmt.Sprintf("s%d.js", i))
		fd.write(body, 0)
		if errno := fd.publish(); errno != 0 {
			t.Fatal(errno)
		}
		inos = append(inos, fd.ino)
	}
	n := 0
	filepath.Walk(dir, func(p string, fi os.FileInfo, err error) error {
		if err == nil && !fi.IsDir() {
			n++
		}
		return nil
	})
	if n != 0 {
		t.Fatalf("small files wrote %d chunk files (they belong in FDB blob rows)", n)
	}
	c := mk("c")
	for _, ino := range inos {
		got, err := readIno(t, c, ino)
		if err != nil || !bytes.Equal(got, body) {
			t.Fatalf("small read ino %d: %v", ino, err)
		}
	}
	if n := c.st.chunksFetched.Load(); n != 0 {
		t.Fatalf("cold small-file reads fetched %d chunks; the getattr reply should carry the bytes", n)
	}
}

// A small file created and published inside a lease batch (group-committed
// on metad) keeps its C1 in the binary inode record: another client reads
// it back, with the bytes riding in the reply.
func TestSmallFileC1ThroughLeaseBatch(t *testing.T) {
	a, b, mk, _ := pair(t)
	d := sharedMkdir(t, a, 1, "lb")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	body := textData(3000)
	in, _, _, _ := a.leasedNew(wire2.OCreate, d, "small.js", 0o644, 0, 0, true, "")
	fd, _ := a.file(in.Ino)
	fd.observe(in)
	fd.write(body, 0)
	if errno := fd.publish(); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.flushFor(in.Ino); errno != 0 {
		t.Fatal(errno)
	}
	h := sha256.Sum256(body)
	want := hex.EncodeToString(h[:])
	var bi *wire2.Inode
	waitFor(t, func() bool {
		var e syscall.Errno
		bi, e = b.lookup(d, "small.js")
		return e == 0 && bi.Size == int64(len(body))
	})
	for _, c := range []*Client{b, mk("c")} {
		g, errno := c.getattr(bi.Ino, true)
		if errno != 0 || g.C1 != want || g.NChunks != 1 {
			t.Fatalf("record after batch: errno %v %+v", errno, g)
		}
		got, err := readIno(t, c, bi.Ino)
		if err != nil || !bytes.Equal(got, body) {
			t.Fatalf("read back: %v", err)
		}
	}
}

// rsync's pattern in a leased directory: create, write, close (publish),
// then utimens. The mtime it sets must survive the batch, for a one-chunk
// file above the inline size too (its publish names the chunk in C1).
func TestMtimeAfterPublishThroughLeaseBatch(t *testing.T) {
	a, _, mk, _ := pair(t)
	d := sharedMkdir(t, a, 1, "mt")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	old := int64(1_700_000_000_000_000_000)
	inos := map[int]uint64{}
	for _, size := range []int{3000, 20000, 1500000} {
		body := textData(size)
		in, _, _, _ := a.leasedNew(wire2.OCreate, d, fmt.Sprintf("f%d", size), 0o644, 0, 0, true, "")
		fd, _ := a.file(in.Ino)
		fd.observe(in)
		fd.write(body, 0)
		if errno := fd.publish(); errno != 0 {
			t.Fatal(errno)
		}
		if _, errno := a.setattrEntry(wire2.Req{Op: wire2.OSetattr, Ino: in.Ino, Set: wire2.SetMtime, Mtime: old}); errno != 0 {
			t.Fatal(errno)
		}
		if errno := a.flushFor(in.Ino); errno != 0 {
			t.Fatal(errno)
		}
		inos[size] = in.Ino
	}
	c := mk("c")
	for size, ino := range inos {
		g, errno := c.getattr(ino, true)
		if errno != 0 || g.Mtime != old || g.Size != int64(size) {
			t.Errorf("size %d: errno %v mtime %d size %d, want mtime %d", size, errno, g.Mtime, g.Size, old)
		}
	}
}
