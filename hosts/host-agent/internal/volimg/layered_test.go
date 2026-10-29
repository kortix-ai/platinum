package volimg

import (
	"bytes"
	"context"
	"maps"
	"math/rand"
	"testing"
)

// Partial writes are kept pending until something reads the block or the
// image is prepared: whatever the mix of writes, reads, shares and zeroing,
// the image must read and publish exactly the bytes an eager copy-up gives.
func TestLayeredPendingWritesMatchEagerCopyUp(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	const nb = 6
	size := int64(nb * BlockSize)
	rnd := rand.New(rand.NewSource(1))
	ref := make([]byte, size)
	base := NewEmptyMap(size, FSInfo{Type: "ext4", BlockSize: 4096})
	changes := map[int64]string{}
	for i := int64(0); i < nb-1; i++ { // the last block is a hole
		b := make([]byte, BlockSize)
		rnd.Read(b)
		sha, _, err := st.Put(ctx, "org", b)
		if err != nil {
			t.Fatal(err)
		}
		changes[i] = sha
		copy(ref[i*BlockSize:], b)
	}
	base, _ = base.With(changes)
	other := make([]byte, BlockSize)
	rnd.Read(other)
	otherSha, _, _ := st.Put(ctx, "org", other)
	shaOf, _ := ParseSHA(otherSha)

	for round := 0; round < 200; round++ {
		// Each round starts from base, not the previous published image. Share
		// its immutable seed blocks without retaining every earlier round's CAS.
		roundStore := &MemStore{objs: maps.Clone(st.objs)}
		img := NewLayered(ctx, roundStore, "org", base, 1<<30)
		want := append([]byte(nil), ref...)
		for op := 0; op < 40; op++ {
			off := rnd.Int63n(size)
			n := min(rnd.Int63n(3*4096)+1, size-off)
			if rnd.Intn(3) == 0 { // fs-block aligned, the way a file is written
				off = off / 4096 * 4096
				n = min(4096*(rnd.Int63n(4)+1), size-off)
			}
			switch rnd.Intn(10) {
			case 0, 1:
				got := make([]byte, n)
				if _, err := img.ReadAt(got, off); err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(got, want[off:off+n]) {
					t.Fatalf("round %d op %d: read [%d,+%d) differs", round, op, off, n)
				}
			case 2:
				i := rnd.Int63n(nb)
				img.Assign(i, shaOf)
				copy(want[i*BlockSize:], other)
			case 3:
				if err := img.Zero(off, n); err != nil {
					t.Fatal(err)
				}
				clear(want[off : off+n])
			case 4: // a whole block
				i := rnd.Int63n(nb)
				b := make([]byte, BlockSize)
				rnd.Read(b)
				if _, err := img.WriteAt(b, i*BlockSize); err != nil {
					t.Fatal(err)
				}
				copy(want[i*BlockSize:], b)
			default:
				b := make([]byte, n)
				rnd.Read(b)
				if _, err := img.WriteAt(b, off); err != nil {
					t.Fatal(err)
				}
				copy(want[off:], b)
			}
		}
		m, _, _, err := img.Publish(ctx, "org/v/commits/c", 4)
		if err != nil {
			t.Fatal(err)
		}
		got := make([]byte, size)
		if _, err := NewLayered(ctx, roundStore, "org", m, 0).ReadAt(got, 0); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("round %d: published image differs", round)
		}
	}
}
