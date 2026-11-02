package volimg

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"sort"
	"strings"
	"testing"
)

type wholeFixture struct {
	img    []byte
	blocks []int64
	shas   map[int64]SHA
}

// newWholeFixture lays out n blocks of random bytes; block 3 repeats block 1.
func newWholeFixture(n int) *wholeFixture {
	f := &wholeFixture{img: make([]byte, n*BlockSize), shas: map[int64]SHA{}}
	for b := 0; b < n; b++ {
		copy(f.img[b*BlockSize:], cdcData(uint64(1000+b), BlockSize))
	}
	copy(f.img[3*BlockSize:(4)*BlockSize], f.img[1*BlockSize:2*BlockSize])
	for b := int64(0); b < int64(n); b++ {
		f.blocks = append(f.blocks, b)
		f.shas[b] = Sum(f.img[b*BlockSize : (b+1)*BlockSize])
	}
	return f
}

func (f *wholeFixture) write(st ChunkWriteStore, blocks []int64, known map[SHA]ChunkRef) (ChunkedResult, error) {
	w := ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_whole", Store: st, Shas: f.shas, Parallel: 2,
		Plan: ChunkPlanIn{Blocks: blocks, Whole: true,
			Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
			Dirty: func(int64) bool { return true }}}
	if known != nil {
		w.Known = func(s SHA) (ChunkRef, bool) { r, ok := known[s]; return r, ok }
	}
	return WriteChunked(context.Background(), w)
}

func (f *wholeFixture) want(b int64) []byte { return f.img[b*BlockSize : (b+1)*BlockSize] }

func packKeys(m *MemStore, org string) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []string
	for k := range m.objs {
		if strings.HasPrefix(k, org+"/packs/") {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

func TestWriteChunkedWhole(t *testing.T) {
	ctx := context.Background()
	f := newWholeFixture(40)
	st := NewMemStore()
	// Shuffle the order the plan is given: it must still lay out ascending.
	blocks := append([]int64(nil), f.blocks...)
	for i := range blocks {
		j := (i * 7) % len(blocks)
		blocks[i], blocks[j] = blocks[j], blocks[i]
	}
	res, err := f.write(st, blocks, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Every block reads back through its recipe.
	for _, b := range f.blocks {
		got, err := st.Get(ctx, "org", f.shas[b].String())
		if err != nil || !bytes.Equal(got, f.want(b)) {
			t.Fatalf("block %d recipe read: %v", b, err)
		}
	}
	// Placed covers every block, and ReadBlocks through the refs agrees.
	if len(res.Placed) != len(f.blocks) {
		t.Fatalf("Placed has %d of %d blocks", len(res.Placed), len(f.blocks))
	}
	var refs []ChunkRef
	for _, b := range f.blocks {
		r, ok := res.Placed[b]
		if !ok {
			t.Fatalf("block %d not placed", b)
		}
		if _, ok := LocEntryOf(r); !ok || r.Sha != f.shas[b] {
			t.Fatalf("block %d placed with a non-whole ref %+v", b, r)
		}
		refs = append(refs, r)
	}
	if res.Placed[3] != res.Placed[1] {
		t.Fatalf("duplicate block stored twice: %+v vs %+v", res.Placed[3], res.Placed[1])
	}
	got, err := st.ReadBlocks(ctx, "org", refs)
	if err != nil {
		t.Fatal(err)
	}
	for i, b := range f.blocks {
		if !bytes.Equal(got[i], f.want(b)) {
			t.Fatalf("block %d ReadBlocks mismatch", b)
		}
	}

	// Pack shape: whole flag, <= 16 blocks, ascending block order.
	blockOf := map[SHA]int64{}
	for _, b := range f.blocks {
		if _, ok := blockOf[f.shas[b]]; !ok {
			blockOf[f.shas[b]] = b
		}
	}
	keys := packKeys(st, "org")
	if len(keys) < 2 {
		t.Fatalf("expected several packs, got %d", len(keys))
	}
	total := 0
	for _, k := range keys {
		body, _ := st.get(k)
		ents, flags, err := DecodePackFooterFlags(body)
		if err != nil {
			t.Fatal(err)
		}
		if flags&PackFlagWhole == 0 {
			t.Fatalf("%s: pack lacks PackFlagWhole (flags %d)", k, flags)
		}
		if len(ents) > 16 {
			t.Fatalf("%s: %d blocks in a pack", k, len(ents))
		}
		prev := int64(-1)
		for _, e := range ents {
			b, ok := blockOf[e.Sha]
			if !ok {
				t.Fatalf("%s: unknown chunk", k)
			}
			if b <= prev {
				t.Fatalf("%s: block %d after %d, not ascending", k, b, prev)
			}
			prev = b
		}
		total += len(ents)
	}
	if total != len(blockOf) {
		t.Fatalf("packs hold %d chunks, want %d distinct blocks", total, len(blockOf))
	}

	// A retry with the first try's Stored chunks stores no new pack.
	known := map[SHA]ChunkRef{}
	for _, r := range res.Stored {
		known[r.Sha] = r
	}
	if len(known) == 0 {
		t.Fatal("first write reported nothing stored")
	}
	res2, err := f.write(st, f.blocks, known)
	if err != nil {
		t.Fatal(err)
	}
	if after := packKeys(st, "org"); strings.Join(after, ",") != strings.Join(keys, ",") {
		t.Fatalf("retry stored new packs: %d -> %d", len(keys), len(after))
	}
	for _, b := range f.blocks {
		if res2.Placed[b] != res.Placed[b] {
			t.Fatalf("retry placed block %d differently", b)
		}
	}
}

func TestReadBlocksVerifiesAndNeverRestores(t *testing.T) {
	ctx := context.Background()
	f := newWholeFixture(4)
	st := NewMemStore()
	res, err := f.write(st, f.blocks, nil)
	if err != nil {
		t.Fatal(err)
	}
	ref := res.Placed[2]

	bad := ref
	bad.Sha = f.shas[0] // names another block's sha
	if _, err := st.ReadBlocks(ctx, "org", []ChunkRef{bad}); err == nil || !strings.Contains(err.Error(), "verification") {
		t.Fatalf("wrong sha must fail verification, got %v", err)
	}

	// The pack is gone from ObjectKey and only in the trash.
	key := ObjectKey("org", KindPacks, ref.Pack.String())
	body, _ := st.get(key)
	st.Delete(key)
	st.set(TrashKey("org", KindPacks, ref.Pack.String()), body)
	_, err = st.ReadBlocks(ctx, "org", []ChunkRef{ref})
	if !errors.Is(err, ErrNotFound) || !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("missing pack: want ErrNotFound/fs.ErrNotExist, got %v", err)
	}
	if _, ok := st.get(key); ok {
		t.Fatal("ReadBlocks restored the pack from the trash")
	}
	// The recipe path still finds it (and may restore: that is its job).
	if got, err := st.Get(ctx, "org", f.shas[2].String()); err != nil || !bytes.Equal(got, f.want(2)) {
		t.Fatalf("recipe path: %v", err)
	}
}
