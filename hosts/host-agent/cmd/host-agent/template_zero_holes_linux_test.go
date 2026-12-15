//go:build linux

package main

import (
	"bytes"
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

const zhPage = zeroHolesPage

// zeroHolesImage writes a memory-image-shaped sparse file: pages are written
// (data, zero or random) or left as a hole, as layout says: 'D' random data,
// 'L' zeros but its last byte, '0' a written all-zero page, '.' a hole.
// Returns its path and its bytes.
func zeroHolesImage(t *testing.T, layout string) (string, []byte) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "memory-ranges")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	want := make([]byte, len(layout)*zhPage)
	for i, c := range layout {
		pg := want[i*zhPage : (i+1)*zhPage]
		switch c {
		case 'D':
			if _, err := rand.Read(pg); err != nil {
				t.Fatal(err)
			}
			pg[0] |= 1 // never all zeros by chance
		case 'L':
			pg[zhPage-1] = 1 // non-zero in its last byte only
		case '0':
		case '.':
			continue
		default:
			t.Fatalf("layout %q: %q", layout, c)
		}
		if _, err := f.WriteAt(pg, int64(i*zhPage)); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Truncate(int64(len(want))); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	return p, want
}

// pageMap is the file's page map as SEEK_DATA/SEEK_HOLE report it: 'd' data, '.' hole.
func pageMap(t *testing.T, p string) string {
	t.Helper()
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	st, _ := f.Stat()
	m := []byte(strings.Repeat(".", int(st.Size()/zhPage)))
	for off := int64(0); off < st.Size(); {
		s, err := unix.Seek(int(f.Fd()), off, unix.SEEK_DATA)
		if err == unix.ENXIO {
			break
		} else if err != nil {
			t.Fatal(err)
		}
		e, err := unix.Seek(int(f.Fd()), s, unix.SEEK_HOLE)
		if err != nil {
			t.Fatal(err)
		}
		for i := s / zhPage; i < e/zhPage; i++ {
			m[i] = 'd'
		}
		off = e
	}
	return string(m)
}

// A template image keeps every byte; its long zero runs, and the short ones at
// an edge of their extent, become holes; a short run inside an extent stays
// data so the image gains no extent for it.
func TestPunchZeroPageRunsFreesZeroRunsAndKeepsEveryByte(t *testing.T) {
	// 0-3 data, 4-23 a 20-page zero run (punched), 24 data, 25-30 a 6-page zero
	// run inside the extent (kept), 31 data, 32-39 a hole, 40-42 zeros at the
	// extent's start (punched), 43 data, 44-46 zeros at the file's end (punched).
	layout := "DDDD" + strings.Repeat("0", 20) + "D" + strings.Repeat("0", 6) + "D" + "........" + "000" + "D" + "000"
	p, want := zeroHolesImage(t, layout)
	if m := pageMap(t, p); m != strings.Repeat("d", 32)+"........"+strings.Repeat("d", 7) {
		t.Skipf("this file system does not keep written zeros as data (map %s)", m)
	}
	res, err := punchZeroPageRuns(p, zeroHolesMinRunPages, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	// The map before the read-back: XFS fills a small gap between writes with an
	// unwritten extent, which SEEK_DATA reports as a hole only while no page of
	// it is in the page cache, and reading the whole file caches it.
	wantMap := "dddd" + strings.Repeat(".", 20) + "d" + strings.Repeat("d", 6) + "d" + "........" + "..." + "d" + "..."
	if m := pageMap(t, p); m != wantMap {
		t.Fatalf("page map after the punch:\n got %s\nwant %s", m, wantMap)
	}
	got, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("the image reads back differently after the punch")
	}
	if res.DataPages != 39 || res.PunchedPages != 26 || res.Runs != 3 || res.Partial {
		t.Fatalf("result %+v, want 39 data pages, 26 punched in 3 runs, whole pass", res)
	}
}

// The threshold is inclusive (a run of exactly minRun pages is punched, one
// page fewer is not), and a page is data when any byte of it is, its last one
// included.
func TestPunchZeroPageRunsThresholdAndLastByte(t *testing.T) {
	// 0 data, 1-16 a 16-page run (punched), 17 data, 18-32 a 15-page run
	// (kept), 33 non-zero only in its last byte, 34-49 a 16-page run
	// (punched), 50 data.
	layout := "D" + strings.Repeat("0", 16) + "D" + strings.Repeat("0", 15) + "L" + strings.Repeat("0", 16) + "D"
	p, want := zeroHolesImage(t, layout)
	if m := pageMap(t, p); m != strings.Repeat("d", len(layout)) {
		t.Skipf("this file system does not keep written zeros as data (map %s)", m)
	}
	res, err := punchZeroPageRuns(p, zeroHolesMinRunPages, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	wantMap := "d" + strings.Repeat(".", 16) + "d" + strings.Repeat("d", 15) + "d" + strings.Repeat(".", 16) + "d"
	if m := pageMap(t, p); m != wantMap {
		t.Fatalf("page map after the punch:\n got %s\nwant %s", m, wantMap)
	}
	got, _ := os.ReadFile(p)
	if !bytes.Equal(got, want) {
		t.Fatal("the image reads back differently after the punch")
	}
	if res.PunchedPages != 32 || res.Runs != 2 {
		t.Fatalf("result %+v, want 32 pages punched in 2 runs", res)
	}
}

// A pass whose budget is spent stops before it changes anything more, and the
// image still reads back the same.
func TestPunchZeroPageRunsStopsAtItsDeadline(t *testing.T) {
	p, want := zeroHolesImage(t, "D"+strings.Repeat("0", 40)+"D")
	res, err := punchZeroPageRuns(p, zeroHolesMinRunPages, time.Now().Add(-time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if !res.Partial || res.PunchedPages != 0 {
		t.Fatalf("result %+v, want a partial pass that punched nothing", res)
	}
	got, _ := os.ReadFile(p)
	if !bytes.Equal(got, want) {
		t.Fatal("the image changed")
	}
}

// An image with no zero page, or no data at all, is left as it is.
func TestPunchZeroPageRunsLeavesAnImageWithoutZeroRuns(t *testing.T) {
	for _, layout := range []string{"DDDDDDDD", "........", "DD0DD0DD"} {
		p, want := zeroHolesImage(t, layout)
		before := pageMap(t, p)
		res, err := punchZeroPageRuns(p, zeroHolesMinRunPages, time.Now().Add(time.Minute))
		if err != nil {
			t.Fatal(err)
		}
		after := pageMap(t, p) // before the read-back (see above)
		got, _ := os.ReadFile(p)
		if !bytes.Equal(got, want) || after != before || res.PunchedPages != 0 {
			t.Fatalf("%s: changed (result %+v, map %s -> %s)", layout, res, before, after)
		}
	}
}
