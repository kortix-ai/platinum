//go:build linux

package vold

import (
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"
)

// The leaf map against a flat model: sets, clones that must not see each
// other's sets, the changed-block walk, and base.bin written whole, in
// place and read back sparse.
func TestImageMapModel(t *testing.T) {
	rng := rand.New(rand.NewPCG(3, 4))
	const nb = 3*SegmentBlocks + 77
	dir := t.TempDir()
	m := EmptyImage(nb * BlockSize)
	model := make([]Sha, nb)
	var onDisk *ImageMap
	for round := 0; round < 40; round++ {
		prev, prevModel := m, append([]Sha(nil), model...)
		m = m.Clone()
		for k := 0; k < rng.IntN(300); k++ {
			i := rng.Int64N(nb)
			var s Sha
			if rng.IntN(4) != 0 {
				s = Sha{byte(rng.Uint32()), byte(round), 1}
			}
			m.Set(i, s)
			model[i] = s
		}
		// The source of the clone kept what it had.
		for i := int64(0); i < nb; i++ {
			if prev.At(i) != prevModel[i] {
				t.Fatalf("round %d: the clone's set reached its source at %d", round, i)
			}
			if m.At(i) != model[i] {
				t.Fatalf("round %d: block %d", round, i)
			}
		}
		var nz int64
		for _, s := range model {
			if !s.IsZero() {
				nz++
			}
		}
		if m.NonZero() != nz {
			t.Fatalf("round %d: %d non-zero, want %d", round, m.NonZero(), nz)
		}
		changed := map[int64]bool{}
		m.EachChanged(prev, func(blk int64, now, was Sha) {
			if now != model[blk] || was != prevModel[blk] || now == was {
				t.Fatalf("round %d: changed block %d", round, blk)
			}
			changed[blk] = true
		})
		for i := int64(0); i < nb; i++ {
			if (model[i] != prevModel[i]) != changed[i] {
				t.Fatalf("round %d: block %d changed=%v", round, i, changed[i])
			}
		}
		if round%3 == 0 {
			onDisk = nil // a full write now and then
		}
		if err := writeBaseDelta(dir, m, onDisk, "img"); err != nil {
			t.Fatal(err)
		}
		onDisk = m
		got, err := readBaseFile(filepath.Join(dir, "base.bin"), nil)
		if err != nil {
			t.Fatal(err)
		}
		for i := int64(0); i < nb; i++ {
			if got.At(i) != model[i] {
				t.Fatalf("round %d: base.bin block %d", round, i)
			}
		}
		raw, _ := os.ReadFile(filepath.Join(dir, "base.bin"))
		if flat, err := unmarshalImageMap(raw, nil); err != nil || flat.NonZero() != nz {
			t.Fatalf("round %d: base.bin read whole: %v", round, err)
		}
		if tag, _ := os.ReadFile(filepath.Join(dir, "base.tag")); string(tag) != "img" {
			t.Fatalf("round %d: tag %q", round, tag)
		}
	}
	// Describe agrees with a map built flat.
	d1, _ := m.Describe(nil)
	d2, _ := mapOfBlocks(model).Describe(nil)
	if string(d1.Canonical()) != string(d2.Canonical()) {
		t.Fatal("Describe differs from the flat map's")
	}
}
