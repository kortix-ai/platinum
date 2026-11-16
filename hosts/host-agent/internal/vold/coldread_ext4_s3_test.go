//go:build linux

package vold

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// treeWalker walks an ext4 image the way a single-threaded tar (or, with
// data false, an `ls -lR`) does through the kernel: each directory's blocks,
// then a stat of every entry, then each file's data front to back, 128 KiB
// at a time, recursing into directories in readdir order. Metadata goes
// through a page cache of filesystem blocks (an inode table miss reads 32
// blocks of the table, as ext4's inode readahead does); data is read once.
type treeWalker struct {
	read  func(off int64, p []byte) error
	bs    int64
	ipg   int64
	isz   int64
	desc  int64
	gdt   int64
	cache map[int64][]byte // fs block -> bytes
	files int
	dirs  int
	bytes int64
	sums  map[string]string // path -> sha256 hex
	data  bool
}

func newTreeWalker(read func(off int64, p []byte) error, data bool) (*treeWalker, error) {
	sb := make([]byte, 1024)
	if err := read(1024, sb); err != nil {
		return nil, err
	}
	if binary.LittleEndian.Uint16(sb[0x38:]) != ext4Magic {
		return nil, errors.New("not ext4")
	}
	w := &treeWalker{read: read, cache: map[int64][]byte{}, sums: map[string]string{}, data: data}
	w.bs = 1024 << binary.LittleEndian.Uint32(sb[0x18:])
	w.ipg = int64(binary.LittleEndian.Uint32(sb[0x28:]))
	w.isz = int64(binary.LittleEndian.Uint16(sb[0x58:]))
	w.desc = 32
	if binary.LittleEndian.Uint32(sb[0x60:])&ext4Incompat64Bit != 0 {
		if d := int64(binary.LittleEndian.Uint16(sb[0xFE:])); d >= 64 {
			w.desc = d
		}
	}
	w.gdt = int64(binary.LittleEndian.Uint32(sb[0x14:])) + 1
	return w, nil
}

// blocks returns n filesystem blocks from fsb, through the cache.
func (w *treeWalker) block(fsb int64) ([]byte, error) {
	if b, ok := w.cache[fsb]; ok {
		return b, nil
	}
	b := make([]byte, w.bs)
	if err := w.read(fsb*w.bs, b); err != nil {
		return nil, err
	}
	w.cache[fsb] = b
	return b, nil
}

// fill reads n blocks from fsb into the cache in one read.
func (w *treeWalker) fill(fsb, n int64) error {
	if _, ok := w.cache[fsb]; ok {
		return nil
	}
	p := make([]byte, n*w.bs)
	if err := w.read(fsb*w.bs, p); err != nil {
		return err
	}
	for i := int64(0); i < n; i++ {
		if _, ok := w.cache[fsb+i]; !ok {
			w.cache[fsb+i] = p[i*w.bs : (i+1)*w.bs]
		}
	}
	return nil
}

func (w *treeWalker) inode(ino int64) ([]byte, error) {
	g, idx := (ino-1)/w.ipg, (ino-1)%w.ipg
	gd, err := w.block(w.gdt + g*w.desc/w.bs)
	if err != nil {
		return nil, err
	}
	d := gd[(g*w.desc)%w.bs:]
	tbl := int64(binary.LittleEndian.Uint32(d[0x8:]))
	if w.desc >= 64 {
		tbl |= int64(binary.LittleEndian.Uint32(d[0x28:])) << 32
	}
	off := idx * w.isz
	fsb := tbl + off/w.bs
	if _, ok := w.cache[fsb]; !ok {
		// ext4's inode readahead: 32 blocks of the table, aligned.
		ra := int64(32)
		start := tbl + (off/w.bs)/ra*ra
		end := min(start+ra, tbl+(w.ipg*w.isz+w.bs-1)/w.bs)
		if err := w.fill(start, end-start); err != nil {
			return nil, err
		}
	}
	b, err := w.block(fsb)
	if err != nil {
		return nil, err
	}
	return b[off%w.bs : off%w.bs+w.isz], nil
}

type wExtent struct{ lblk, pblk, n int64 }

func (w *treeWalker) extents(node []byte, out []wExtent) ([]wExtent, error) {
	if binary.LittleEndian.Uint16(node[0:]) != ext4ExtentMagic {
		return out, errors.New("bad extent magic")
	}
	entries := int(binary.LittleEndian.Uint16(node[2:]))
	depth := binary.LittleEndian.Uint16(node[6:])
	for k := 0; k < entries; k++ {
		e := node[12+12*k:]
		if depth == 0 {
			n := int64(binary.LittleEndian.Uint16(e[4:]))
			unwritten := n > 32768
			if unwritten {
				n -= 32768
			}
			p := int64(binary.LittleEndian.Uint16(e[6:]))<<32 | int64(binary.LittleEndian.Uint32(e[8:]))
			if unwritten {
				p = -1
			}
			out = append(out, wExtent{int64(binary.LittleEndian.Uint32(e[0:])), p, n})
			continue
		}
		leaf := int64(binary.LittleEndian.Uint16(e[8:]))<<32 | int64(binary.LittleEndian.Uint32(e[4:]))
		b, err := w.block(leaf)
		if err != nil {
			return out, err
		}
		if out, err = w.extents(b, out); err != nil {
			return out, err
		}
	}
	return out, nil
}

func (w *treeWalker) walk(dirIno int64, path string) error {
	ino, err := w.inode(dirIno)
	if err != nil {
		return err
	}
	w.dirs++
	exts, err := w.extents(ino[0x28:0x28+60], nil)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	type ent struct {
		ino  int64
		typ  byte
		name string
	}
	var ents []ent
	for _, e := range exts {
		if e.pblk < 0 {
			continue
		}
		if err := w.fill(e.pblk, min(e.n, 32)); err != nil {
			return err
		}
		for i := int64(0); i < e.n; i++ {
			b, err := w.block(e.pblk + i)
			if err != nil {
				return err
			}
			for off := 0; off+8 <= len(b); {
				in := int64(binary.LittleEndian.Uint32(b[off:]))
				rl := int(binary.LittleEndian.Uint16(b[off+4:]))
				nl := int(b[off+6])
				if rl < 8 || off+rl > len(b) {
					break
				}
				if in != 0 && off+8+nl <= len(b) {
					name := string(b[off+8 : off+8+nl])
					if name != "." && name != ".." {
						ents = append(ents, ent{in, b[off+7], name})
					}
				}
				off += rl
			}
		}
	}
	for _, e := range ents {
		p := path + "/" + e.name
		ino, err := w.inode(e.ino) // the stat
		if err != nil {
			return err
		}
		switch e.typ {
		case 2:
			if err := w.walk(e.ino, p); err != nil {
				return err
			}
		case 1:
			w.files++
			size := int64(binary.LittleEndian.Uint32(ino[0x4:])) | int64(binary.LittleEndian.Uint32(ino[0x6C:]))<<32
			w.bytes += size
			if !w.data {
				continue
			}
			sum, err := w.file(ino, size)
			if err != nil {
				return fmt.Errorf("%s: %w", p, err)
			}
			w.sums[p] = sum
		}
	}
	return nil
}

func (w *treeWalker) file(ino []byte, size int64) (string, error) {
	h := sha256.New()
	if size == 0 {
		return hex.EncodeToString(h.Sum(nil)), nil
	}
	if binary.LittleEndian.Uint32(ino[0x20:])&ext4InodeExtents == 0 {
		return "", errors.New("not an extent file")
	}
	exts, err := w.extents(ino[0x28:0x28+60], nil)
	if err != nil {
		return "", err
	}
	sort.Slice(exts, func(i, j int) bool { return exts[i].lblk < exts[j].lblk })
	buf := make([]byte, 128<<10)
	zero := make([]byte, w.bs)
	pos := int64(0) // logical bytes written to h
	for _, e := range exts {
		for pos < min(e.lblk*w.bs, size) { // a hole
			n := min(w.bs, min(e.lblk*w.bs, size)-pos)
			h.Write(zero[:n])
			pos += n
		}
		end := min((e.lblk+e.n)*w.bs, size)
		for pos < end {
			n := min(int64(len(buf)), end-pos)
			if e.pblk < 0 {
				clear(buf[:n])
			} else if err := w.read(e.pblk*w.bs+(pos-e.lblk*w.bs), buf[:(n+4095)&^4095]); err != nil {
				return "", err
			}
			h.Write(buf[:n])
			pos += n
		}
	}
	for pos < size {
		n := min(w.bs, size-pos)
		h.Write(zero[:n])
		pos += n
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// walkImage walks the tree of an ext4 image read through read.
func walkImage(read func(off int64, p []byte) error, data bool) (*treeWalker, error) {
	w, err := newTreeWalker(read, data)
	if err != nil {
		return nil, err
	}
	return w, w.walk(2, ".")
}

// readManifest reads `sha256sum` output (hash, two spaces, ./path).
func readManifest(p string) (map[string]string, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	out := map[string]string{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		h, path, ok := strings.Cut(sc.Text(), "  ")
		if ok {
			out[path] = h
		}
	}
	return out, sc.Err()
}

// TestColdReadExt4Tree measures the first walk of a real ext4 image, stored
// as a format 2 volume in a real bucket, through a mount that has just
// opened: cold L1, cold recipe cache. It runs with PT_COLDREAD_S3=1,
// PT_COLDREAD_IMAGE (an ext4 image file) and the host's PT_S3_* variables;
// PT_COLDREAD_MANIFEST (`sha256sum` of every file, as ./path) checks every
// file's bytes. Each rep runs, on a new mount each:
//   - first: a first-ever open (no boot trace), then a tar of the tree;
//   - meta: a first-ever open, then an `ls -lR` (stat every entry, no data);
//   - repeat: an open with the boot trace the first open left, then a tar;
//   - third: an open with the trace the repeat left (two mounts recorded);
//   - seq: a first-ever open, then a front-to-back read of the whole image.
func TestColdReadExt4Tree(t *testing.T) {
	if os.Getenv("PT_COLDREAD_S3") != "1" || os.Getenv("PT_COLDREAD_IMAGE") == "" {
		t.Skip("PT_COLDREAD_S3 or PT_COLDREAD_IMAGE not set")
	}
	img, err := os.Open(os.Getenv("PT_COLDREAD_IMAGE"))
	if err != nil {
		t.Fatal(err)
	}
	defer img.Close()
	fi, _ := img.Stat()
	nblk := int(fi.Size() / BlockSize)
	fileRead := func(off int64, p []byte) error {
		_, err := img.ReadAt(p, off)
		if errors.Is(err, io.EOF) {
			err = nil
		}
		return err
	}
	direct, err := walkImage(fileRead, true)
	if err != nil {
		t.Fatalf("walk of the image file: %v", err)
	}
	refSums := direct.sums
	if mp := os.Getenv("PT_COLDREAD_MANIFEST"); mp != "" {
		want, err := readManifest(mp)
		if err != nil {
			t.Fatal(err)
		}
		if bad := diffSums(refSums, want); bad != "" {
			t.Fatalf("the walker disagrees with the manifest: %s", bad)
		}
		refSums = want
	}
	t.Logf("image: %d blocks, %d dirs, %d files, %.0f MB of file data", nblk, direct.dirs, direct.files, float64(direct.bytes)/1e6)

	mc, tr, bucket := newColdClient(t)
	// The host's batch memory: L1/16 within 64..512 MiB; a prod host's
	// cache puts it at 512 MiB (PT_COLDREAD_BATCH_MIB).
	batchMiB := int64(512)
	if v := os.Getenv("PT_COLDREAD_BATCH_MIB"); v != "" {
		fmt.Sscan(v, &batchMiB)
	}
	volimg.SetBatchMemory(batchMiB << 20)
	// PT_COLDREAD_YIELD_MS: how long an open prefetch's batch waits for
	// waiting reads (tailYieldMax; -1 never).
	if v := os.Getenv("PT_COLDREAD_YIELD_MS"); v != "" {
		var ms int64
		fmt.Sscan(v, &ms)
		old := tailYieldMax
		tailYieldMax = time.Duration(ms) * time.Millisecond
		defer func() { tailYieldMax = old }()
	}
	start := time.Now()
	f := buildFixtureFrom(t, mc, bucket, nblk, func(b int, buf []byte, cuts []int) bool {
		if err := fileRead(int64(b)*BlockSize, buf); err != nil {
			t.Error(err)
			return false
		}
		return slices.ContainsFunc(buf, func(c byte) bool { return c != 0 })
	})
	defer f.remove()
	used := 0
	for _, s := range f.shas {
		if !s.IsZero() {
			used++
		}
	}
	t.Logf("fixture: %d of %d blocks stored in %.1fs", used, nblk, time.Since(start).Seconds())

	reps := 3
	if v := os.Getenv("PT_COLDREAD_REPS"); v != "" {
		fmt.Sscan(v, &reps)
	}
	modes := []string{"first", "meta", "repeat", "third", "seq"}
	if v := os.Getenv("PT_COLDREAD_MODES"); v != "" {
		modes = strings.Split(v, ",")
	}
	ctx := context.Background()
	// The boot trace each mode's open left: a repeat opens with the trace of
	// a first open, a third with the trace of a repeat (two mounts recorded).
	traces := map[string][]byte{}
	from := map[string]string{"repeat": "first", "third": "repeat"}
	for rep := 0; rep < reps; rep++ {
		for _, mode := range modes {
			m, _ := f.mount(t)
			ref := openTraceable(t, m)
			if prev, ok := from[mode]; ok {
				if traces[prev] == nil {
					t.Logf("%s rep %d: no trace yet", mode, rep)
					m.d.cancel()
					continue
				}
				m.d.putLocalTrace(ref.ImageSha, traces[prev])
			}
			time.Sleep(200 * time.Millisecond)
			tr.reset()
			t0 := time.Now()
			openHooks(m)
			read := func(off int64, p []byte) error { return m.readAt(ctx, p, off) }
			var w *treeWalker
			if mode == "seq" {
				err = seqRead(ctx, m, int64(nblk)*BlockSize, 8)
			} else {
				w, err = walkImage(read, mode != "meta")
			}
			el := time.Since(t0)
			if err != nil {
				t.Fatalf("%s rep %d: %v", mode, rep, err)
			}
			extra := ""
			if w != nil {
				if mode != "meta" {
					if bad := diffSums(w.sums, refSums); bad != "" {
						t.Fatalf("%s rep %d: %s", mode, rep, bad)
					}
				}
				extra = fmt.Sprintf("%d dirs %d files", w.dirs, w.files)
			}
			// S3 reads of the open and the walk, the data phase's last among them.
			time.Sleep(time.Second)
			t.Logf("%s rep %d: %.2fs %s, cold reads %d  %s", mode, rep, el.Seconds(), extra, m.coldReads.Load(), tr)
			if mode == "first" {
				// The same walk with every block local: the floor the
				// cold walks are measured against.
				t1 := time.Now()
				if _, err := walkImage(read, true); err != nil {
					t.Fatal(err)
				}
				t.Logf("warm rep %d: %.2fs", rep, time.Since(t1).Seconds())
			}
			m.closeTrace()
			m.trace.wg.Wait()
			if tb, err := os.ReadFile(filepath.Join(m.d.traceDir(), ref.ImageSha)); err == nil {
				traces[mode] = tb
			}
			m.d.cancel()
		}
	}
}

// openTraceable makes m a fresh open of a commit of the fixture: its image
// description in the daemon's data dir, as a mount opened from the control
// plane finds it.
func openTraceable(t *testing.T, m *Mount) CommitRef {
	t.Helper()
	dir := m.d.cfg.DataDir
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	img := m.ls.Load().base
	desc, bodies := describeImage(t, img)
	for s, body := range bodies {
		if err := os.WriteFile(filepath.Join(dir, "maps", *desc.Segments[s]), body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	raw := desc.Canonical()
	ref := CommitRef{CommitID: "vc_cold", ImageSha: sum(raw).String(), SizeBytes: img.SizeBytes}
	if err := os.WriteFile(filepath.Join(dir, "images", ref.ImageSha), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	m.d.metaSem = make(chan struct{}, metaSlots(m.d.cfg.Parallelism))
	m.st.VolumeID, m.st.MountedCommit, m.st.BaseRef = "vol_cold", ref, ref
	return ref
}

// openHooks starts what Daemon.Open starts for a fresh format 2 mount.
func openHooks(m *Mount) {
	m.startBootTrace()
	go m.d.warmRecipes(m.org(), m.key(), m.ls.Load().base, m.stopCh)
}

// seqRead reads [0, total) front to back with qd reads of 512 KiB in flight.
func seqRead(ctx context.Context, m *Mount, total int64, qd int) error {
	const io = 512 << 10
	var next atomic.Int64
	var wg sync.WaitGroup
	errs := make(chan error, qd)
	for w := 0; w < qd; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, io)
			for {
				off := next.Add(io) - io
				if off >= total {
					return
				}
				if err := m.readAt(ctx, buf[:min(io, total-off)], off); err != nil {
					errs <- err
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	return <-errs
}

// diffSums describes how got differs from want ("" when it does not).
func diffSums(got, want map[string]string) string {
	var bad []string
	for p, h := range want {
		if g, ok := got[p]; !ok {
			bad = append(bad, "missing "+p)
		} else if g != h {
			bad = append(bad, "differs "+p)
		}
	}
	for p := range got {
		if _, ok := want[p]; !ok {
			bad = append(bad, "extra "+p)
		}
	}
	if len(bad) == 0 {
		return ""
	}
	sort.Strings(bad)
	return fmt.Sprintf("%d of %d files: %s", len(bad), len(want), strings.Join(bad[:min(5, len(bad))], ", "))
}
