package volimg

// A database's page count is the guest's to write: a WAL commit frame's
// "database size" field, or a hot journal's original page count. With
// 0xFFFFFFFF, SQLiteSame and SQLiteImage.Write walked four billion pages and
// then wrapped their uint32 counter and walked forever, holding the volume
// lock of the merge that asked. Each case runs under a deadline, so a
// regression fails here instead of hanging the suite.

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"testing"
	"time"
)

// walWithCommit is a WAL holding one valid frame, page 1, that commits a
// database of nPages pages.
func walWithCommit(ps int, nPages uint32) []byte {
	h := make([]byte, 32)
	binary.BigEndian.PutUint32(h[0:], 0x377f0682) // little-endian checksums
	binary.BigEndian.PutUint32(h[4:], 3007000)
	binary.BigEndian.PutUint32(h[8:], uint32(ps))
	copy(h[16:24], "saltsalt")
	s1, s2 := walChecksum(binary.LittleEndian, h[:24], 0, 0)
	binary.BigEndian.PutUint32(h[24:], s1)
	binary.BigEndian.PutUint32(h[28:], s2)
	fh := make([]byte, 24)
	binary.BigEndian.PutUint32(fh[0:], 1)
	binary.BigEndian.PutUint32(fh[4:], nPages)
	copy(fh[8:16], h[16:24])
	data := make([]byte, ps)
	copy(data, sqliteMagic)
	s1, s2 = walChecksum(binary.LittleEndian, fh[:8], s1, s2)
	s1, s2 = walChecksum(binary.LittleEndian, data, s1, s2)
	binary.BigEndian.PutUint32(fh[16:], s1)
	binary.BigEndian.PutUint32(fh[20:], s2)
	return append(append(h, fh...), data...)
}

// hotJournal is a one-sector hot journal with no records whose header says
// the database had origPages pages.
func hotJournal(ps int, origPages uint32) []byte {
	j := make([]byte, 512)
	copy(j, "\xd9\xd5\x05\xf9\x20\xa1\x63\xd7")
	binary.BigEndian.PutUint32(j[16:], origPages)
	binary.BigEndian.PutUint32(j[20:], 512) // sector
	binary.BigEndian.PutUint32(j[24:], uint32(ps))
	return j
}

func TestSQLitePageCountCannotOutrunTheFiles(t *testing.T) {
	db, err := os.ReadFile("testdata/sqlite/wal-ckpt.db")
	if err != nil {
		t.Fatal(err)
	}
	ps := int(binary.BigEndian.Uint16(db[16:18]))
	dbPages := uint32(len(db) / ps)
	for _, tc := range []struct {
		name string
		f    SQLiteFiles
	}{
		{"a WAL commit of 0xFFFFFFFF pages", SQLiteFiles{WAL: &BytesFile{Data: walWithCommit(512, 0xffffffff)}}},
		{"a hot journal of 0xFFFFFFFF original pages", SQLiteFiles{Journal: &BytesFile{Data: hotJournal(512, 0xffffffff)}}},
		// Small enough that the old code finished: 1000 pages no file holds,
		// staged as zeros.
		{"a WAL commit of pages no file holds", SQLiteFiles{DB: &BytesFile{Data: db}, WAL: &BytesFile{Data: walWithCommit(ps, dbPages+1000)}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var same bool
			var sameErr, imgErr error
			done := make(chan struct{})
			go func() {
				defer close(done)
				same, sameErr = SQLiteSame(tc.f, tc.f)
				img, err := SQLiteCommitted(tc.f)
				if err == nil {
					if err = img.Write(io.Discard, false); err == nil {
						err = fmt.Errorf("an image of %d bytes was written", img.Size)
					}
				}
				imgErr = err
			}()
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("still walking pages after 10 s: the guest's page count drives the loop")
			}
			if sameErr != nil || same {
				t.Fatalf("SQLiteSame = %v, %v; want false, nil (files this does not model are never the same)", same, sameErr)
			}
			if !errors.Is(imgErr, ErrNotSQLite) {
				t.Fatalf("SQLiteCommitted: %v, want ErrNotSQLite (handled per file)", imgErr)
			}
		})
	}
}
