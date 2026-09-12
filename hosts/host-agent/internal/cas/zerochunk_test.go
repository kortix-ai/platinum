package cas

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"path"
	"testing"
)

// A CAS-assembled rootfs is mostly holes that we were filling in.
//
// Prod 2026-08-13: a 20 GiB rootfs assembled from 20,480 chunks carries 20,618
// extents (ChunkSize == the RAID0 swidth, so XFS stripe-aligns every
// FICLONERANGE into its own AG and none of them ever coalesce), and 14,387 of
// them — 69.8% — point at ONE physical megabyte whose content is zeros. Every
// whole-file reflink of that file is O(extents) at ~2.1 ms/extent, and it is
// reflinked on the create path, the restore path, the staging path, and once an
// hour by its own backup.
//
// These tests pin the fix at the two places it can silently stop working: the
// bound (a zero chunk must cost NOTHING — no GET, no ioctl) and the contract
// (the assembled bytes must still be exactly what the manifest describes).

// zeroChunkContent builds a blob whose chunk layout is known: two chunks of
// real data, three of zeros, and a SHORT trailing chunk of zeros — the tail is
// its own case because it is hashed at its own length.
func zeroChunkContent() (blob []byte, nonZeroChunks int) {
	b := make([]byte, ChunkSize*5+ChunkSize/2)
	for i := 0; i < ChunkSize; i++ {
		b[i] = 0xa1                        // chunk 0: data
		b[ChunkSize*3+i] = byte(i%251 + 1) // chunk 3: data, no zero bytes
	}
	// chunks 1, 2, 4 and the half-size chunk 5 are left zero.
	return b, 2
}

func TestZeroChunksCostNoFetchAndNoClone(t *testing.T) {
	// THE BOUND. Work is proportional to the chunks that carry data, not to
	// the size of the image. With a cold chunk cache every chunk the
	// materializer does not skip must show up as an S3 GET, so the GET count
	// is a direct, unfakeable count of the chunks it touched.
	r := newRig(t, "tpl_zero_bound")
	blob, nonZero := zeroChunkContent()
	r.publish(blob)

	if err := r.materialize(int64(len(blob))); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(blob, "zero-skipping materialize")

	// +1 for the manifest object itself.
	if got, want := r.fake.getCount(), nonZero+1; got != want {
		t.Fatalf("materialize issued %d S3 GETs for a 6-chunk image with %d non-zero chunks, want %d — "+
			"a zero chunk was fetched, so it was also cloned, so it also became an extent",
			got, nonZero, want)
	}
}

func TestZeroChunksNeedNoChunkObjectAtAll(t *testing.T) {
	// THE BOUND CANNOT STARVE, and the skip cannot be a deferral: it depends
	// on nothing outside the manifest. Delete the zero chunk from S3 and leave
	// the local cache cold — there is no queue to wait on, nothing to fall back
	// to, and the materialize must still produce the right bytes immediately.
	//
	// This is also the strongest correctness statement available: the bytes are
	// asserted equal while the only copy of them is gone.
	r := newRig(t, "tpl_zero_absent")
	blob, _ := zeroChunkContent()
	r.publish(blob)

	for _, n := range []int{ChunkSize, ChunkSize / 2} {
		sum := sha256.Sum256(make([]byte, n))
		sha := hex.EncodeToString(sum[:])
		r.fake.del(path.Join(r.prefix, ChunkKeyPrefix, sha[:2], sha))
	}

	if err := r.materialize(int64(len(blob))); err != nil {
		t.Fatalf("materialize failed with the zero chunk absent from S3: %v — the skip is not "+
			"unconditional, so it is doing work that can queue or fail", err)
	}
	r.assertRootfs(blob, "zero chunk absent from S3")
}

func TestZeroChunkSkipIsLengthExact(t *testing.T) {
	// The tail is hashed at its own length, so it has its own zero digest. An
	// implementation that compares every chunk against the FULL-length digest
	// silently stops skipping the tail; one that compares against the tail
	// digest everywhere would skip nothing. Both are invisible in the assembled
	// bytes, which is why this is asserted on the digests directly.
	full := zeroChunkSHA(ChunkSize)
	tail := zeroChunkSHA(ChunkSize / 2)
	if full == tail {
		t.Fatal("zeroChunkSHA ignores its length argument — the short tail chunk cannot be recognised")
	}
	// The digest is a fixed point of the format, not an implementation detail:
	// it is the name of the hottest file in every prod host's chunk cache
	// (/var/platinum/data/cas-chunks/30/30e14955…). If this ever changes, every
	// already-uploaded manifest stops being skippable.
	if want := "30e14955ebf1352266dc2ff8067e68104607e750abb9d3b36582b8af909fcb58"; full != want {
		t.Fatalf("zeroChunkSHA(ChunkSize) = %s, want %s (sha256 of 1 MiB of zeros)", full, want)
	}
	if zeroChunkSHA(0) != "" || zeroChunkSHA(-1) != "" {
		t.Fatal("zeroChunkSHA(n<=0) must return a value that can never equal a 64-hex manifest entry")
	}
	// And the digest really is over zeros, not over whatever make() gave us.
	sum := sha256.Sum256(bytes.Repeat([]byte{0}, 4096))
	if zeroChunkSHA(4096) != hex.EncodeToString(sum[:]) {
		t.Fatal("zeroChunkSHA does not hash a run of zero bytes")
	}
}
