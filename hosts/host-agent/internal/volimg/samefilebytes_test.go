package volimg

import (
	"bytes"
	"errors"
	"testing"
)

// countingImage is an image of fixed bytes that counts what is read of it.
type countingImage struct {
	data []byte
	read int64
}

func (c *countingImage) ReadAt(p []byte, off int64) (int, error) {
	if off+int64(len(p)) > int64(len(c.data)) {
		return 0, errors.New("read past the image")
	}
	c.read += int64(len(p))
	return copy(p, c.data[off:]), nil
}

// sameFile is a file of size bytes at image offset 0 of img, whose aligned
// whole blocks have the shas shas gives.
func sameFile(img *countingImage, size int64, shas map[int64]SHA) *ImageFile {
	return &ImageFile{Img: img, Entry: &Entry{Type: TypeFile, Size: uint64(size),
		Extents: []Extent{{FileOff: 0, ImageOff: 0, Len: uint64(size)}}},
		BlockSHA: func(i int64) (SHA, bool) { s, ok := shas[i]; return s, ok }}
}

func TestSameFileBytesComparesSharedBlocksBySha(t *testing.T) {
	const size = 5*BlockSize + 1000 // five whole blocks and an edge
	data := bytes.Repeat([]byte{7}, size)
	shared := map[int64]SHA{}
	for i := int64(0); i < 5; i++ {
		shared[i] = SHA{byte(i + 1)}
	}

	t.Run("equal shas read only the edge, past a budget smaller than the file", func(t *testing.T) {
		ia, ib := &countingImage{data: data}, &countingImage{data: data}
		same, err := SameFileBytes(sameFile(ia, size, shared), sameFile(ib, size, shared), BlockSize)
		if err != nil || !same {
			t.Fatalf("same=%v err=%v, want true", same, err)
		}
		if ia.read != 1000 || ib.read != 1000 {
			t.Fatalf("read %d and %d bytes, want only the 1000-byte edge", ia.read, ib.read)
		}
	})

	t.Run("a different sha decides without a read", func(t *testing.T) {
		other := map[int64]SHA{}
		for k, v := range shared {
			other[k] = v
		}
		other[3] = SHA{99}
		ia, ib := &countingImage{data: data}, &countingImage{data: data}
		same, err := SameFileBytes(sameFile(ia, size, shared), sameFile(ib, size, other), 1<<40)
		if err != nil || same {
			t.Fatalf("same=%v err=%v, want false", same, err)
		}
		if ia.read != 0 || ib.read != 0 {
			t.Fatalf("read %d and %d bytes, want none", ia.read, ib.read)
		}
	})

	t.Run("unshared bytes past the budget read as different, unread", func(t *testing.T) {
		ia, ib := &countingImage{data: data}, &countingImage{data: data}
		same, err := SameFileBytes(sameFile(ia, size, nil), sameFile(ib, size, nil), 2*BlockSize)
		if err != nil || same {
			t.Fatalf("same=%v err=%v, want false past the budget", same, err)
		}
		if ia.read != 0 || ib.read != 0 {
			t.Fatalf("read %d and %d bytes, want none", ia.read, ib.read)
		}
	})

	t.Run("unshared bytes within the budget are read and compared", func(t *testing.T) {
		changed := append([]byte(nil), data...)
		changed[size-1] = 8
		ia, ib := &countingImage{data: data}, &countingImage{data: changed}
		same, err := SameFileBytes(sameFile(ia, size, shared), sameFile(ib, size, shared), BlockSize)
		if err != nil || same {
			t.Fatalf("same=%v err=%v, want false: the edge differs", same, err)
		}
	})
}
