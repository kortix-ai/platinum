package volimg

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
)

// The chunk catalog records a sample of the chunks, not every chunk.
//
// One catalog row per chunk cost the control plane's database ~15 GB per TB
// of unique data (one ~440-byte row per 32 KiB chunk, with its indexes), and
// its Bloom filter of the org's shas stopped holding them at ~2.4 TB. A pack
// already says which chunks it holds (its footer, DecodePackFooter), and the
// chunks of a file, or of a set of files written together, land together in
// the same packs, in the order they were written. So the catalog only needs
// to find the pack: it records a chunk's ref when the chunk is a hook (its
// sha's first byte is below catalogHookByte: 1 chunk in 64), and the first
// chunk of each pack (its anchor). That is ~1/64 of the chunks plus one per
// 8 MiB pack: ~0.66 M rows per TB instead of ~33.6 M.
//
// A writer asks about the hooks of what it is to store, and about its run
// breaks: a chunk it does not know right after one it knows, which is where
// the next pack of a run being deduplicated starts, so it is that pack's
// anchor. A stored answer names a pack, whose footer the writer reads (one
// ranged GET of its tail): every chunk of it is then known. The cache
// (catalogcache.go) holds them, so the rest of the write, and the next
// writes on this host, find them there.
//
// What it costs: a duplicate the catalog would have found alone (a run of
// data written before with no hook or break in it) is stored again. That is
// dedup lost, never data: every reuse still claims its pack (claimPack)
// before any recipe names it, as with any catalog answer, and the sweep
// follows recipes. TestSampledCatalogStudy measures the loss.

// catalogHookByte: a chunk whose sha starts with a byte below it is a hook
// (1 in 256/catalogHookByte). The control plane holds the same rule
// (isCatalogHook). A var for the study only.
var catalogHookByte byte = 4

const (
	// footerSuffix: the bytes of a pack's tail one read takes, enough for a footer of ~1000 chunks.
	footerSuffix = 64 << 10
	// maxFooterLen bounds a footer read again whole (a pack of the smallest chunks).
	maxFooterLen = 8 << 20
)

// IsCatalogHook says whether the catalog records a chunk whatever pack holds it.
func IsCatalogHook(s SHA) bool { return s[0] < catalogHookByte }

// CatalogKeep is the part of a report the catalog records: each hook, and the
// first ref of each pack (its anchor; a pack's refs come in the order its
// chunks were added). The control plane applies the same rule to what it is
// sent (apps/api/src/vol/chunks.ts catalogKeep).
func CatalogKeep(refs []ChunkRef) []ChunkRef {
	first := map[SHA]bool{}
	out := make([]ChunkRef, 0, len(refs)/32+1)
	for _, r := range refs {
		anchor := !first[r.Pack]
		first[r.Pack] = true
		if anchor || IsCatalogHook(r.Sha) {
			out = append(out, r)
		}
	}
	return out
}

func shaLess(a, b SHA) bool {
	for i := range a {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

// PackFooterReader reads the chunk list of a stored pack (DecodePackFooter,
// with Pack set); ErrNotFound when the pack is gone.
type PackFooterReader interface {
	PackFooter(ctx context.Context, org string, sha SHA) ([]ChunkRef, error)
}

// PackFooter reads a pack's footer with a ranged GET of its tail (and one
// more of the whole footer when it is longer). A pack in the trash is not
// read: the writer stores the chunks again, as for a gone pack.
func (s *S3Store) PackFooter(ctx context.Context, org string, sha SHA) ([]ChunkRef, error) {
	key := s.key(ObjectKey(org, KindPacks, sha.String()))
	tail, err := s.getHedgedRange(ctx, key, getTimeout, footerSuffix+64, false, -1, footerSuffix)
	if err != nil {
		return nil, err
	}
	refs, err := decodeFooterTail(tail)
	if errors.Is(err, errFooterShort) {
		n := int64(binary.LittleEndian.Uint32(tail[len(tail)-8:])) + 8
		if n > maxFooterLen {
			return nil, fmt.Errorf("volimg: pack %s footer of %d bytes", sha, n)
		}
		if tail, err = s.getHedgedRange(ctx, key, getTimeout, n+64, false, -1, n); err != nil {
			return nil, err
		}
		refs, err = decodeFooterTail(tail)
	}
	if err != nil {
		return nil, fmt.Errorf("pack %s: %w", sha, err)
	}
	for i := range refs {
		refs[i].Pack = sha
	}
	return refs, nil
}

// PackFooter reads a pack's footer (MemStore: the org's live packs only).
func (m *MemStore) PackFooter(_ context.Context, org string, sha SHA) ([]ChunkRef, error) {
	body, ok := m.get(ObjectKey(org, KindPacks, sha.String()))
	if !ok {
		return nil, ErrNotFound
	}
	refs, err := DecodePackFooter(body)
	if err != nil {
		return nil, err
	}
	for i := range refs {
		refs[i].Pack = sha
	}
	return refs, nil
}

var errFooterShort = errors.New("volimg: pack footer longer than the tail read")

// decodeFooterTail decodes a footer from the tail of a pack. The frames ahead
// of it are not there, so an entry's range is checked against the footer's
// own start as DecodePackFooter checks it against the body.
func decodeFooterTail(tail []byte) ([]ChunkRef, error) {
	if len(tail) < 8 || string(tail[len(tail)-4:]) != string(magicPackEnd[:]) {
		return nil, errors.New("volimg: bad pack trailer")
	}
	n := int(binary.LittleEndian.Uint32(tail[len(tail)-8:]))
	if n+8 > len(tail) {
		return nil, errFooterShort
	}
	// The tail does not say where the footer starts in the pack: an entry
	// is held to the farthest any could reach (maxObject), and a read of it
	// checks the frame it names anyway.
	return decodeFooter(tail[len(tail)-8-n:len(tail)-8], maxObject)
}
