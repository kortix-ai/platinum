package volimg

// A guest can hard-link one heavily fragmented file thousands of times. The
// index walks must hold its extent list once, not once per link: pt-volfs
// writes an inode's whole list into an IGETN reply each time the request names
// it, and each directory's reply decodes a copy of its own.

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sync"
	"syscall"
	"testing"
)

const (
	fakeRootIno = 2
	fakeFileIno = 12
	fakeDirIno0 = 100
)

// fakeVolfs serves STAT, READDIR and IGETN of the helper protocol on pipes for
// a root holding dirs directories, each holding links names of one regular
// file with extents extents, and records every IGETN request.
type fakeVolfs struct {
	mu      sync.Mutex
	asked   [][]uint32 // the inodes of each IGETN request
	extents []Extent
	nlink   uint32
}

func newFakeVolfs(t *testing.T, dirs, links, extents int) (*Volfs, *fakeVolfs) {
	t.Helper()
	f := &fakeVolfs{extents: make([]Extent, extents), nlink: uint32(dirs * links)}
	for i := range f.extents {
		f.extents[i] = Extent{FileOff: uint64(i) << 12, ImageOff: uint64(2*i) << 12, Len: 4096}
	}
	reqR, reqW := io.Pipe()
	repR, repW := io.Pipe()
	v := &Volfs{in: reqW, out: bufio.NewReader(repR), done: make(chan struct{})}
	go func() {
		defer repW.Close()
		br := bufio.NewReader(reqR)
		for {
			var hdr [5]byte
			if _, err := io.ReadFull(br, hdr[:]); err != nil {
				return
			}
			payload := make([]byte, binary.LittleEndian.Uint32(hdr[:4])-1)
			if _, err := io.ReadFull(br, payload); err != nil {
				return
			}
			body, errno := f.answer(hdr[4], payload, dirs, links)
			out := binary.LittleEndian.AppendUint32(nil, uint32(4+len(body)))
			out = binary.LittleEndian.AppendUint32(out, uint32(errno))
			if _, err := repW.Write(append(out, body...)); err != nil {
				return
			}
		}
	}()
	t.Cleanup(func() { reqW.Close(); repR.Close() })
	return v, f
}

func (f *fakeVolfs) entry(ino uint32) *Entry {
	switch {
	case ino == fakeFileIno:
		return &Entry{Type: TypeFile, Mode: 0o100644, Size: uint64(len(f.extents)) << 12, Ino: fakeFileIno, Nlink: f.nlink, Extents: f.extents}
	case ino == fakeRootIno || ino >= fakeDirIno0:
		return &Entry{Type: TypeDir, Mode: 0o40755, Ino: uint64(ino), Nlink: 2}
	}
	return nil
}

func (f *fakeVolfs) answer(op byte, p []byte, dirs, links int) ([]byte, syscall.Errno) {
	le := binary.LittleEndian
	switch op {
	case opStat:
		if r := (&reader{b: p}); r.str16() == "" {
			return appendEntry(nil, f.entry(fakeRootIno)), 0
		}
		return putStr(nil, "no such file"), syscall.ENOENT
	case opReadDir:
		var b []byte
		switch ino := le.Uint32(p); {
		case ino == fakeRootIno:
			b = le.AppendUint32(b, uint32(dirs))
			for i := 0; i < dirs; i++ {
				b = le.AppendUint32(b, uint32(fakeDirIno0+i))
				b = append(b, 2)
				b = putStr(b, fmt.Sprintf("d%04d", i))
			}
		default:
			b = le.AppendUint32(b, uint32(links))
			for i := 0; i < links; i++ {
				b = le.AppendUint32(b, fakeFileIno)
				b = append(b, 1)
				b = putStr(b, fmt.Sprintf("link%04d", i))
			}
		}
		return b, 0
	case opIGetN:
		n := le.Uint32(p)
		inos := make([]uint32, n)
		for i := range inos {
			inos[i] = le.Uint32(p[4+4*i:])
		}
		f.mu.Lock()
		f.asked = append(f.asked, inos)
		f.mu.Unlock()
		b := le.AppendUint32(nil, n)
		for _, ino := range inos {
			e := f.entry(ino)
			if e == nil {
				b = le.AppendUint32(b, uint32(syscall.ENOENT))
				continue
			}
			b = le.AppendUint32(b, 0)
			b = appendEntry(b, e)
		}
		return b, 0
	}
	return putStr(nil, "op not faked"), syscall.ENOSYS
}

// maxAsks is the most times one IGETN request named the file.
func (f *fakeVolfs) maxAsks() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	most := 0
	for _, req := range f.asked {
		n := 0
		for _, ino := range req {
			if ino == fakeFileIno {
				n++
			}
		}
		most = max(most, n)
	}
	return most
}

func TestIndexWalksHoldAHardLinkedFilesExtentsOnce(t *testing.T) {
	const dirs, links, extents = 8, 200, 25_000
	t.Run("FullIndex", func(t *testing.T) {
		fs, fake := newFakeVolfs(t, dirs, links, extents)
		ops, err := FullIndex(context.Background(), fs, [16]byte{1})
		if err != nil {
			t.Fatal(err)
		}
		if n := fake.maxAsks(); n != 1 {
			t.Fatalf("one IGETN request named the file %d times: its %d extents were in the reply that often", n, extents)
		}
		var first *Extent
		files := 0
		for _, op := range ops {
			e := op.Entry
			if e.Type != TypeFile {
				continue
			}
			files++
			if len(e.Extents) != extents {
				t.Fatalf("%s: %d extents, want %d", e.Path, len(e.Extents), extents)
			}
			if first == nil {
				first = &e.Extents[0]
			} else if &e.Extents[0] != first {
				t.Fatalf("%s holds its own copy of the extent list: %d links held %d MB", e.Path, dirs*links, dirs*links*extents*24>>20)
			}
		}
		if files != dirs*links {
			t.Fatalf("%d file entries, want %d (every link is still a path of the index)", files, dirs*links)
		}
	})
	t.Run("StreamFullIndex", func(t *testing.T) {
		fs, fake := newFakeVolfs(t, dirs, links, extents)
		n := 0
		if err := StreamFullIndex(context.Background(), fs, [16]byte{1}, func(e *Entry) error {
			if e.Type == TypeFile {
				n++
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if got := fake.maxAsks(); got != 1 || n != dirs*links {
			t.Fatalf("one IGETN request named the file %d times; %d links emitted, want %d", got, n, dirs*links)
		}
	})
}

// The extents a full walk keeps count in its budget: a walk that keeps more
// extents than the budget holds fails instead of growing past it.
func TestFullIndexChargesTheExtentsItKeeps(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	SetMaxWalkBytes(256 << 10) // a few paths, not 25k extents (600 KB)
	fs, _ := newFakeVolfs(t, 1, 1, 25_000)
	_, err := FullIndex(context.Background(), fs, [16]byte{1})
	if !errors.Is(err, ErrWalkTooLarge) {
		t.Fatalf("got %v, want ErrWalkTooLarge", err)
	}
	SetMaxWalkBytes(0)
	if _, err := FullIndex(context.Background(), fs, [16]byte{1}); err != nil {
		t.Fatalf("under the default budget: %v", err)
	}
}

// igetOnce asks for each inode once and gives every link its own Entry.
func TestIgetOnceAsksForEachInodeOnce(t *testing.T) {
	var asked []uint32
	get := func(inos []uint32) ([]*Entry, error) {
		asked = append([]uint32(nil), inos...)
		out := make([]*Entry, len(inos))
		for i, ino := range inos {
			if ino != 9 {
				out[i] = &Entry{Ino: uint64(ino), Extents: []Extent{{Len: uint64(ino)}}}
			}
		}
		return out, nil
	}
	got, err := igetOnce([]uint32{5, 7, 5, 9, 5, 7}, get)
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(asked) != "[5 7 9]" {
		t.Fatalf("asked %v, want each inode once", asked)
	}
	if len(got) != 6 || got[3] != nil || got[0] == got[2] || got[0].Ino != 5 || got[2].Ino != 5 || got[5].Ino != 7 ||
		&got[0].Extents[0] != &got[4].Extents[0] {
		t.Fatalf("got %v: want one Entry per name, links sharing the extent list, unallocated nil", got)
	}
	got[2].Path = "b"
	if got[0].Path == "b" {
		t.Fatal("two links share one Entry: setting one's path set the other's")
	}
}
