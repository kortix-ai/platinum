package volgw

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// convRig is a gateway over a real ext4 image (pt-volfs) holding a format 1
// volume: files of several sizes, duplicated content, and a file that spans
// blocks. Skipped without PT_VOLFS_TEST_HELPER like the merge rig.
type convRig struct {
	*mergeRig
	g    *Gateway
	head volimg.CommitRef
}

func newConvRig(t *testing.T) *convRig {
	r := &convRig{mergeRig: newMergeRig(t, 0)}
	// The journal is per org and process wide: one org per test.
	r.org = fmt.Sprintf("conv%d", time.Now().UnixNano())
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	r.g = g
	r.head = r.genesis(256<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		mkdirT(r.mergeRig, fs, "d")
		for i := 0; i < 60; i++ {
			writeBench(r.mergeRig, fs, img, fmt.Sprintf("d/small%03d", i), benchBytes(i, 700+i*911))
		}
		// The same bytes twice (a block-aligned copy dedupes), a file over
		// several blocks, and a highly compressible one.
		writeBench(r.mergeRig, fs, img, "d/big1", benchBytes(500, 5<<20+4321))
		writeBench(r.mergeRig, fs, img, "d/big2", benchBytes(500, 5<<20+4321))
		writeBench(r.mergeRig, fs, img, "d/zeros", bytes.Repeat([]byte{7}, 3<<20))
	})
	return r
}

func (r *convRig) req() ConvertReq {
	return ConvertReq{OrgID: r.org, VolumeID: r.vol, Commit: r.head}
}

func (r *convRig) recipeKey(sha string) string {
	return volimg.ObjectKey(r.org, volimg.KindRecipes, sha)
}

// wholeBlocks counts the whole block objects of the org: a conversion never
// removes one.
func (r *convRig) wholeBlocks() int {
	n := 0
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, r.head)
	r.must(err)
	seen := map[string]bool{}
	for i := int64(0); i < m.NumBlocks(); i++ {
		if s, hole := m.Block(i); !hole && !seen[s] {
			seen[s] = true
			if ok, _ := r.st.Has(r.ctx, r.org, s); ok {
				n++
			}
		}
	}
	return n
}

func TestConvertStoresVerifiesAndKeepsWholeBlocks(t *testing.T) {
	r := newConvRig(t)
	before := r.wholeBlocks()
	res, err := r.g.Convert(r.ctx, r.req())
	r.must(err)
	if !res.AllVerified || res.Failed != 0 {
		t.Fatalf("not verified: %+v", res)
	}
	if res.Distinct == 0 || res.Converted != res.Distinct || res.Skipped != 0 {
		t.Fatalf("converted %d of %d distinct (skipped %d)", res.Converted, res.Distinct, res.Skipped)
	}
	if res.WholeCompared != res.Distinct {
		t.Fatalf("compared %d of %d blocks byte for byte with their whole copy", res.WholeCompared, res.Distinct)
	}
	if res.Recipes == 0 || res.NewChunks == 0 || res.Packs == 0 {
		t.Fatalf("nothing written: %+v", res)
	}
	if res.WalkedImage {
		t.Fatalf("the commit's own index should give the files, not a walk")
	}
	if got := r.wholeBlocks(); got != before {
		t.Fatalf("whole blocks went from %d to %d: a conversion deletes none", before, got)
	}
	// Every block is readable from its recipe alone.
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, r.head)
	r.must(err)
	for i := int64(0); i < m.NumBlocks(); i++ {
		s, hole := m.Block(i)
		if hole {
			continue
		}
		rec, err := r.st.GetRecipe(r.ctx, r.org, s)
		r.must(err)
		buf := make([]byte, volimg.BlockSize)
		r.must(rec.Assemble(r.ctx, buf, func(c context.Context, refs []volimg.ChunkRef) ([][]byte, error) {
			return r.st.ReadChunks(c, r.org, refs)
		}))
		whole, err := r.st.GetMeta(r.ctx, volimg.KindBlocks, r.org, s)
		r.must(err)
		if !bytes.Equal(buf, whole) {
			t.Fatalf("block %d differs", i)
		}
	}
}

func TestConvertIsIdempotentAndSkipsWhatItStored(t *testing.T) {
	r := newConvRig(t)
	first, err := r.g.Convert(r.ctx, r.req())
	r.must(err)
	puts := r.st.Puts
	again, err := r.g.Convert(r.ctx, r.req())
	r.must(err)
	if !again.AllVerified || again.Converted != 0 || again.Skipped != first.Distinct {
		t.Fatalf("second run: %+v", again)
	}
	if r.st.Puts != puts {
		t.Fatalf("a rerun of a finished conversion wrote %d objects", r.st.Puts-puts)
	}
}

func TestConvertRedoesABlockWhoseRecipeIsGoneOrWrong(t *testing.T) {
	r := newConvRig(t)
	first, err := r.g.Convert(r.ctx, r.req())
	r.must(err)
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, r.head)
	r.must(err)
	var shas []string
	seen := map[string]bool{}
	for i := int64(0); i < m.NumBlocks() && len(shas) < 3; i++ {
		if s, hole := m.Block(i); !hole && !seen[s] {
			seen[s] = true
			shas = append(shas, s)
		}
	}
	if len(shas) < 3 {
		t.Fatalf("the image has %d distinct blocks", len(shas))
	}
	// One recipe lost; another replaced by a valid recipe of a different block.
	r.st.Delete(r.recipeKey(shas[0]))
	other, err := r.st.GetRecipe(r.ctx, r.org, shas[2])
	r.must(err)
	r.must(r.st.PutRecipe(r.ctx, r.org, shas[1], other))
	// The journal says all of it is stored, so the run skips them and the
	// verify finds the two bad ones and converts them again.
	res, err := r.g.Convert(r.ctx, r.req())
	r.must(err)
	if res.Redone != 2 || !res.AllVerified || res.Failed != 0 {
		t.Fatalf("redo: %+v (first run converted %d)", res, first.Converted)
	}
}

func TestConvertVerifyOnlyRefusesAnUnconvertedVolume(t *testing.T) {
	r := newConvRig(t)
	rq := r.req()
	rq.VerifyOnly = true
	res, err := r.g.Convert(r.ctx, rq)
	r.must(err)
	if res.AllVerified || res.Failed != res.Distinct || res.Recipes != 0 {
		t.Fatalf("verify-only on a format 1 volume must fail every block and write nothing: %+v", res)
	}
}

func TestConvertWithoutAnIndexWalksTheImage(t *testing.T) {
	r := newConvRig(t)
	rq := r.req()
	rq.Commit.IndexSha = ""
	res, err := r.g.Convert(r.ctx, rq)
	r.must(err)
	if !res.WalkedImage || !res.AllVerified || res.FilesCut == 0 {
		t.Fatalf("walk fallback: %+v", res)
	}
}

func TestConvertBatchesThatSplitFilesStillVerify(t *testing.T) {
	r := newConvRig(t)
	rq := r.req()
	rq.BatchBlocks, rq.Parallel = 2, 3
	res, err := r.g.Convert(r.ctx, rq)
	r.must(err)
	if !res.AllVerified || res.Batches < 3 {
		t.Fatalf("small batches: %+v", res)
	}
}

func TestConvertNewerHeadStoresOnlyWhatChanged(t *testing.T) {
	r := newConvRig(t)
	first, err := r.g.Convert(r.ctx, r.req())
	r.must(err)
	// A write right after: one more file, a new head.
	next := r.side(r.head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r.mergeRig, fs, img, "d/late", benchBytes(900, 2<<20+77))
	})
	rq := r.req()
	rq.Commit = next
	res, err := r.g.Convert(r.ctx, rq)
	r.must(err)
	if !res.AllVerified {
		t.Fatalf("second head: %+v", res)
	}
	if res.Skipped == 0 || res.Converted >= first.Converted {
		t.Fatalf("the second pass should keep the first's blocks (skipped %d, converted %d of %d)", res.Skipped, res.Converted, first.Converted)
	}
}

// A recipe the journal skips was stored (its packs written or claimed) at most
// convertDoneTTL ago, a claimed pack may already have been up to
// PackTrustedFor old, and the flip comes up to the command's 4 h after the
// last block was stored. The sum stays under the sweep's 48 h trash floor.
func TestConvertJournalKeepsTheGCMargin(t *testing.T) {
	const gcTrashFloor = 48 * time.Hour
	const flipWithin = 4 * time.Hour
	if got := convertDoneTTL + volimg.PackTrustedFor + flipWithin; got >= gcTrashFloor {
		t.Fatalf("journal TTL %s + pack trust %s + flip %s = %s, not under the %s trash floor", convertDoneTTL, volimg.PackTrustedFor, flipWithin, got, gcTrashFloor)
	}
}

// The finish of a live conversion (SkipStored) leaves a block whose recipe a
// moved mount stored as it is: nothing is written over, and it is verified.
func TestConvertSkipStoredWritesNoRecipeOver(t *testing.T) {
	r := newConvRig(t)
	first, err := r.g.Convert(r.ctx, r.req())
	r.must(err)
	// What the journal does not know (a mount stored these recipes).
	convertJournals.Delete(r.org)
	r.g, err = New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	puts := r.st.Puts
	req := r.req()
	req.SkipStored = true
	res, err := r.g.Convert(r.ctx, req)
	r.must(err)
	if !res.AllVerified || res.Converted != 0 || res.Skipped != first.Distinct || r.st.Puts != puts {
		t.Fatalf("finish over stored recipes: %+v, %d objects written", res, r.st.Puts-puts)
	}
}

// With a verified base, only the blocks the base does not name are converted
// and verified, and they verify from their recipes alone.
func TestConvertBaseConvertsAndVerifiesOnlyTheDelta(t *testing.T) {
	r := newConvRig(t)
	if _, err := r.g.Convert(r.ctx, r.req()); err != nil {
		t.Fatal(err)
	}
	next := r.side(r.head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r.mergeRig, fs, img, "d/late", benchBytes(900, 2<<20+77))
	})
	base := r.head
	rq := r.req()
	rq.Commit = next
	rq.Base = &base
	res, err := r.g.Convert(r.ctx, rq)
	r.must(err)
	bm, _ := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, base)
	nm, _ := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, next)
	have := map[string]bool{}
	for i := int64(0); i < bm.NumBlocks(); i++ {
		if s, hole := bm.Block(i); !hole {
			have[s] = true
		}
	}
	delta := map[string]bool{}
	for i := int64(0); i < nm.NumBlocks(); i++ {
		if s, hole := nm.Block(i); !hole && !have[s] {
			delta[s] = true
		}
	}
	if !res.AllVerified || res.Distinct != len(delta) || res.Verified != len(delta) || res.BaseDistinct == 0 {
		t.Fatalf("delta %d: %+v", len(delta), res)
	}
	for s := range delta {
		if _, err := r.st.GetRecipe(r.ctx, r.org, s); err != nil {
			t.Fatalf("delta block %s has no recipe: %v", s, err)
		}
	}
}

// A delta over the limit is refused before anything is stored.
func TestConvertBaseRefusesATooLargeDelta(t *testing.T) {
	r := newConvRig(t)
	if _, err := r.g.Convert(r.ctx, r.req()); err != nil {
		t.Fatal(err)
	}
	next := r.side(r.head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r.mergeRig, fs, img, "d/late", benchBytes(901, 2<<20+77))
	})
	base := r.head
	rq := r.req()
	rq.Commit, rq.Base, rq.MaxDeltaBlocks = next, &base, 1
	puts := r.st.Puts
	_, err := r.g.Convert(r.ctx, rq)
	if err == nil || !strings.Contains(err.Error(), "delta_too_large") {
		t.Fatalf("want delta_too_large, got %v", err)
	}
	if r.st.Puts != puts {
		t.Fatalf("stored %d objects before refusing", r.st.Puts-puts)
	}
}

// A base that cannot be loaded fails the run (the hold falls back; a no-flip pass starts over).
func TestConvertBaseUnavailableFails(t *testing.T) {
	r := newConvRig(t)
	bad := r.head
	bad.CommitID = "vc_nothere"
	bad.ImageSha = strings.Repeat("d", 64)
	rq := r.req()
	rq.Base = &bad
	if _, err := r.g.Convert(r.ctx, rq); err == nil || !strings.Contains(err.Error(), "base_unavailable") {
		t.Fatalf("want base_unavailable, got %v", err)
	}
}
