//go:build linux

package vold

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"testing"
)

// diffStore is a block store for dirtyBetween: blocks by sha, reads counted.
type diffStore struct {
	mu     sync.Mutex
	blocks map[Sha][]byte
	reads  int
}

func newDiffStore() *diffStore { return &diffStore{blocks: map[Sha][]byte{}} }

// put stores a block that is zero but for the given units, each filled
// with its byte, and returns its sha.
func (s *diffStore) put(units map[int]byte) Sha {
	b := make([]byte, BlockSize)
	for u, c := range units {
		for i := 0; i < UnitSize; i++ {
			b[u*UnitSize+i] = c
		}
	}
	sha := sum(b)
	s.mu.Lock()
	s.blocks[sha] = b
	s.mu.Unlock()
	return sha
}

func (s *diffStore) fetch(_ context.Context, sha Sha, p []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reads++
	b, ok := s.blocks[sha]
	if !ok {
		return errors.New("block not found")
	}
	copy(p, b)
	return nil
}

func mapOf(blocks ...Sha) *ImageMap {
	return &ImageMap{SizeBytes: int64(len(blocks)) * BlockSize, Blocks: blocks}
}

func TestDirtyBetween(t *testing.T) {
	ctx := context.Background()
	s := newDiffStore()
	d0 := s.put(map[int]byte{0: 'a', 9: 'b'})
	d1 := s.put(map[int]byte{0: 'a', 9: 'b', 7: 'x'})
	only3 := s.put(map[int]byte{3: 'h'})
	only5 := s.put(map[int]byte{5: 'g'})
	var hole Sha
	for _, c := range []struct {
		name      string
		base, img *ImageMap
		want      []Extent
		blocks    int
	}{
		{"identical", mapOf(d0, d0, d0), mapOf(d0, d0, d0), []Extent{}, 0},
		{"one unit", mapOf(d0, d0, d0), mapOf(d0, d0, d1), []Extent{unit(2*BlockSize + 7*UnitSize)}, 1},
		{"hole to data", mapOf(d0, hole), mapOf(d0, only3), []Extent{unit(BlockSize + 3*UnitSize)}, 1},
		{"data to hole", mapOf(d0, only5), mapOf(d0, hole), []Extent{unit(BlockSize + 5*UnitSize)}, 1},
		{"grown", mapOf(d0, d0), mapOf(d0, d0, hole, only3), []Extent{unit(3*BlockSize + 3*UnitSize)}, 1},
		{"shrunk", mapOf(d0, d0, only5), mapOf(d0, d0), []Extent{}, 0},
		{"unreadable old block", mapOf(d0, Sha{1}), mapOf(d0, d0), []Extent{{Off: BlockSize, Len: BlockSize}}, 1},
		{"adjacent units merge", mapOf(hole), mapOf(s.put(map[int]byte{4: 'm', 5: 'n', 6: 'o', 255: 'z'})),
			[]Extent{{Off: 4 * UnitSize, Len: 3 * UnitSize}, unit(255 * UnitSize)}, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, n, err := dirtyBetween(ctx, c.base, c.img, nil, s.fetch)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, c.want) || n != c.blocks {
				t.Fatalf("dirty %v (%d blocks), want %v (%d)", got, n, c.want, c.blocks)
			}
		})
	}
}

// A segment both maps name by the same sha is the same blocks: never read.
func TestDirtyBetweenSkipsEqualSegments(t *testing.T) {
	s := newDiffStore()
	a, b := s.put(map[int]byte{1: 'a'}), s.put(map[int]byte{1: 'b'})
	seg := "same"
	base, img := mapOf(a, a), mapOf(a, b)
	base.segShas, img.segShas = []*string{&seg}, []*string{&seg}
	got, _, err := dirtyBetween(context.Background(), base, img, nil, s.fetch)
	if err != nil || len(got) != 0 || s.reads != 0 {
		t.Fatalf("dirty %v err %v reads %d: an equal segment was compared", got, err, s.reads)
	}
	other := "other"
	img.segShas = []*string{&other}
	if got, _, _ := dirtyBetween(context.Background(), base, img, nil, s.fetch); !reflect.DeepEqual(got, []Extent{unit(BlockSize + UnitSize)}) {
		t.Fatalf("dirty %v across differing segments", got)
	}
}

// uniqueMap is an image of n data blocks with distinct shas.
func uniqueMap(n int, salt byte) *ImageMap {
	m := &ImageMap{SizeBytes: int64(n) * BlockSize, Blocks: make([]Sha, n)}
	for i := range m.Blocks {
		m.Blocks[i] = Sha{salt, byte(i), byte(i >> 8), 1}
	}
	return m
}

// Past the block bound the diff gives up before it reads anything.
func TestDirtyBetweenBlockCap(t *testing.T) {
	for _, differ := range []int{diffMinBlocks, diffMinBlocks + 1} {
		t.Run(fmt.Sprint(differ), func(t *testing.T) {
			s := newDiffStore()
			base := uniqueMap(300, 1)
			img := &ImageMap{SizeBytes: base.SizeBytes, Blocks: append([]Sha(nil), base.Blocks...)}
			for i := 0; i < differ; i++ {
				img.Blocks[i] = Sha{2, byte(i), byte(i >> 8), 1}
			}
			_, n, err := dirtyBetween(context.Background(), base, img, nil, s.fetch)
			if n != differ {
				t.Fatalf("%d differing blocks, want %d", n, differ)
			}
			if over := differ > diffMinBlocks; over != errors.Is(err, errTooDifferent) {
				t.Fatalf("err %v with %d blocks differing", err, differ)
			}
			if differ > diffMinBlocks && s.reads != 0 {
				t.Fatalf("%d reads before giving up", s.reads)
			}
		})
	}
	// A tenth of the data blocks, when that is more.
	base := uniqueMap(5000, 1)
	img := &ImageMap{SizeBytes: base.SizeBytes, Blocks: append([]Sha(nil), base.Blocks...)}
	for i := 0; i < 400; i++ {
		img.Blocks[i] = Sha{2, byte(i), byte(i >> 8), 1}
	}
	geom := &ext4Geom{bs: 4096, inodeSize: 256, inodesPerGroup: 8192}
	if got := diffBlockCap(img, geom); got != 500 {
		t.Fatalf("cap %d, want 500", got)
	}
	if got := diffBlockCap(img, nil); got != diffMinBlocks {
		t.Fatalf("cap without a geometry %d, want %d", got, diffMinBlocks)
	}
}

// Past the candidate bound (inodes in the differing inode-table blocks)
// the diff gives up before it reads anything.
func TestDirtyBetweenCandidateCap(t *testing.T) {
	s := newDiffStore()
	base := uniqueMap(3000, 1)
	// 300 groups, each a 1 MiB inode table (4096 inodes of 256 bytes) at
	// image block 1 + i.
	geom := &ext4Geom{bs: 4096, inodeSize: 256, inodesPerGroup: 4096}
	for i := 0; i < 300; i++ {
		geom.groups = append(geom.groups, ext4Group{inodeTable: int64(1+i) * (BlockSize / 4096)})
	}
	for _, differ := range []int{256, 257} {
		img := &ImageMap{SizeBytes: base.SizeBytes, Blocks: append([]Sha(nil), base.Blocks...)}
		var blocks []int64
		for i := 1; i <= differ; i++ {
			img.Blocks[i] = Sha{2, byte(i), byte(i >> 8), 1}
			blocks = append(blocks, int64(i))
		}
		if got := geom.tableInodesIn(blocks); got != int64(differ)*4096 {
			t.Fatalf("%d inodes in %d table blocks", got, differ)
		}
		if differ == 256 {
			continue // at the bound: it would read
		}
		_, _, err := dirtyBetween(context.Background(), base, img, geom, s.fetch)
		if !errors.Is(err, errTooDifferent) || s.reads != 0 {
			t.Fatalf("err %v reads %d, want errTooDifferent before any read", err, s.reads)
		}
	}
	// Blocks outside the tables, and half a table, count what they hold.
	if got := geom.tableInodesIn([]int64{0, 2000}); got != 0 {
		t.Fatalf("%d inodes outside the tables", got)
	}
	half := &ext4Geom{bs: 4096, inodeSize: 256, inodesPerGroup: 2048, groups: []ext4Group{{inodeTable: 256 + 128}}}
	if got := half.tableInodesIn([]int64{1, 2}); got != 2048 {
		t.Fatalf("%d inodes in a table across two blocks, want 2048", got)
	}
}
