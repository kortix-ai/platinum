// Package clist stores a file version's chunk list as a tree of
// content-addressed list blocks, so a version that changes a few chunks
// writes a few blocks and shares every other block with the version it came
// from (and with any other file, version, fork or volume holding the same
// entries).
//
// Shape. A list of n ≥ 1 entries (32-byte chunk names; all zeros = a hole)
// is cut into leaves of Fanout entries; the last leaf holds the rest. If
// there is more than one leaf, the leaf names are cut the same way into
// level-1 nodes, and so on until one block remains: the root. The shape
// depends only on n, so the root name is a function of the list alone:
// equal lists have equal roots, wherever they are.
//
// Block bytes: one tag byte (1 = leaf, 2 = node) then the 32-byte entries.
// A block's name is the sha256 of its bytes.
package clist

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
)

// Fanout: entries per block. 1024 × 32 B = 32 KiB blocks; a leaf covers
// 1 GiB of file at 1 MiB chunks; a two-level tree covers 1 TiB.
const Fanout = 1024

const (
	tagLeaf = 1
	tagNode = 2
)

type Hash [32]byte

var Zero Hash

func (h Hash) String() string { return hex.EncodeToString(h[:]) }

// Parse: a hex chunk name ("" = hole).
func Parse(s string) (Hash, error) {
	var h Hash
	if s == "" {
		return h, nil
	}
	if len(s) != 64 {
		return h, fmt.Errorf("clist: bad name %q", s)
	}
	_, err := hex.Decode(h[:], []byte(s))
	return h, err
}

// Name: the hex form, "" for a hole.
func Name(h Hash) string {
	if h == Zero {
		return ""
	}
	return h.String()
}

// Get returns a block's bytes by name.
type Get func(Hash) ([]byte, error)

// Block is a block to store (name, bytes).
type Block struct {
	H Hash
	B []byte
}

var ErrBadBlock = errors.New("clist: bad block")

// levels: the entry counts per level, leaves first: [n, leaves, nodes1, ...]
// ending with 1 (the root). n == 0 has no tree.
func levels(n int) []int {
	ls := []int{n}
	for n > 1 || len(ls) == 1 {
		n = (n + Fanout - 1) / Fanout
		ls = append(ls, n)
		if n <= 1 {
			break
		}
	}
	return ls
}

// Depth: the number of block levels of a list of n entries (0 for n == 0).
func Depth(n int) int {
	if n <= 0 {
		return 0
	}
	return len(levels(n)) - 1
}

func encode(tag byte, ents []Hash) Block {
	b := make([]byte, 1+32*len(ents))
	b[0] = tag
	for i, e := range ents {
		copy(b[1+32*i:], e[:])
	}
	return Block{H: sha256.Sum256(b), B: b}
}

// Decode checks a block against its name and returns its tag and entries.
func Decode(h Hash, b []byte) (byte, []Hash, error) {
	if len(b) < 1+32 || (len(b)-1)%32 != 0 || (b[0] != tagLeaf && b[0] != tagNode) || len(b) > 1+32*Fanout {
		return 0, nil, ErrBadBlock
	}
	if sha256.Sum256(b) != h {
		return 0, nil, fmt.Errorf("clist: block %s: content does not match its name", h)
	}
	ents := make([]Hash, (len(b)-1)/32)
	for i := range ents {
		copy(ents[i][:], b[1+32*i:])
	}
	return b[0], ents, nil
}

// Build makes the tree of a whole list: its root and every block.
func Build(list []Hash) (Hash, []Block) {
	if len(list) == 0 {
		return Zero, nil
	}
	var out []Block
	cur := list
	tag := byte(tagLeaf)
	for {
		var next []Hash
		for i := 0; i < len(cur); i += Fanout {
			j := min(i+Fanout, len(cur))
			b := encode(tag, cur[i:j])
			out = append(out, b)
			next = append(next, b.H)
		}
		if len(next) == 1 {
			return next[0], out
		}
		cur, tag = next, tagNode
	}
}

// Root: the root name of a list, without keeping its blocks.
func Root(list []Hash) Hash {
	r, _ := Build(list)
	return r
}

func fetch(get Get, h Hash, tag byte) ([]Hash, error) {
	b, err := get(h)
	if err != nil {
		return nil, err
	}
	t, ents, err := Decode(h, b)
	if err != nil {
		return nil, err
	}
	if t != tag {
		return nil, fmt.Errorf("clist: block %s: tag %d, want %d", h, t, tag)
	}
	return ents, nil
}

// Range returns entries [from, to) of the list of n entries under root.
// It reads the interior blocks on the way and only the leaves it needs.
func Range(get Get, root Hash, n, from, to int) ([]Hash, error) {
	if from < 0 || to > n || from > to {
		return nil, fmt.Errorf("clist: range [%d,%d) of %d", from, to, n)
	}
	if from == to {
		return nil, nil
	}
	ls := levels(n)
	out := make([]Hash, 0, to-from)
	// span: entries covered by one block at level l (0 = leaf)
	var walk func(h Hash, l, base int) error
	walk = func(h Hash, l, base int) error {
		span := 1
		for i := 0; i <= l; i++ {
			span *= Fanout
		}
		tag := byte(tagNode)
		if l == 0 {
			tag = tagLeaf
		}
		ents, err := fetch(get, h, tag)
		if err != nil {
			return err
		}
		child := span / Fanout
		want := min(n-base, span)
		if l == 0 {
			if len(ents) != want {
				return fmt.Errorf("clist: leaf %s: %d entries, want %d", h, len(ents), want)
			}
			a, b := max(from-base, 0), min(to-base, len(ents))
			out = append(out, ents[a:b]...)
			return nil
		}
		if len(ents) != (want+child-1)/child {
			return fmt.Errorf("clist: node %s: %d entries, want %d", h, len(ents), (want+child-1)/child)
		}
		for i, c := range ents {
			cb := base + i*child
			if cb+child <= from || cb >= to {
				continue
			}
			if err := walk(c, l-1, cb); err != nil {
				return err
			}
		}
		return nil
	}
	if err := walk(root, len(ls)-2, 0); err != nil {
		return nil, err
	}
	return out, nil
}

// Leaves returns the names of the leaves of the list of n entries under
// root (reading interior blocks only). For a one-leaf list it is [root].
func Leaves(get Get, root Hash, n int) ([]Hash, error) {
	if n <= 0 {
		return nil, nil
	}
	ls := levels(n)
	cur := []Hash{root}
	for l := len(ls) - 2; l > 0; l-- {
		var next []Hash
		for _, h := range cur {
			ents, err := fetch(get, h, tagNode)
			if err != nil {
				return nil, err
			}
			next = append(next, ents...)
		}
		cur = next
	}
	if len(cur) != ls[1] {
		return nil, fmt.Errorf("clist: %d leaves, want %d", len(cur), ls[1])
	}
	return cur, nil
}

// Ent is one changed entry of a patch.
type Ent struct {
	I int
	H Hash
}

// Patch makes the list of newN entries that equals the old list (oldN
// entries under oldRoot; oldN may be 0) cut or extended with holes to newN,
// with ents applied. It reads the old interior blocks and the old leaves it
// changes, and returns the new root and only the blocks that are not in the
// old tree.
func Patch(get Get, oldRoot Hash, oldN, newN int, ents []Ent) (Hash, []Block, error) {
	if newN <= 0 {
		return Zero, nil, nil
	}
	for _, e := range ents {
		if e.I < 0 || e.I >= newN {
			return Zero, nil, fmt.Errorf("clist: patch index %d of %d", e.I, newN)
		}
	}
	var oldLeaves []Hash
	var err error
	if oldN > 0 {
		if oldLeaves, err = Leaves(get, oldRoot, oldN); err != nil {
			return Zero, nil, err
		}
	}
	byLeaf := map[int][]Ent{}
	for _, e := range ents {
		byLeaf[e.I/Fanout] = append(byLeaf[e.I/Fanout], e)
	}
	nl := (newN + Fanout - 1) / Fanout
	oldLastFull := oldN / Fanout // leaves [0, oldLastFull) of the old list are full
	newLastFull := newN / Fanout
	var out []Block
	have := map[Hash]bool{}
	for _, h := range oldLeaves {
		have[h] = true
	}
	leaves := make([]Hash, nl)
	for li := 0; li < nl; li++ {
		pe := byLeaf[li]
		if len(pe) == 0 && li < oldLastFull && li < newLastFull {
			leaves[li] = oldLeaves[li] // full in both and untouched
			continue
		}
		want := min(newN-li*Fanout, Fanout)
		var cur []Hash
		if li < len(oldLeaves) {
			if cur, err = fetch(get, oldLeaves[li], tagLeaf); err != nil {
				return Zero, nil, err
			}
		}
		ent := make([]Hash, want)
		copy(ent, cur)
		sort.SliceStable(pe, func(a, b int) bool { return pe[a].I < pe[b].I })
		for _, e := range pe {
			ent[e.I-li*Fanout] = e.H
		}
		b := encode(tagLeaf, ent)
		leaves[li] = b.H
		if !have[b.H] {
			have[b.H] = true
			out = append(out, b)
		}
	}
	if nl == 1 {
		return leaves[0], out, nil
	}
	// interior levels: rebuild, keeping only blocks the old tree lacks
	oldNodes := map[Hash]bool{}
	if oldN > 0 && len(oldLeaves) > 1 {
		if err := interior(get, oldRoot, Depth(oldN)-1, oldNodes); err != nil {
			return Zero, nil, err
		}
	}
	cur := leaves
	for {
		var next []Hash
		for i := 0; i < len(cur); i += Fanout {
			b := encode(tagNode, cur[i:min(i+Fanout, len(cur))])
			next = append(next, b.H)
			if !oldNodes[b.H] && !have[b.H] {
				have[b.H] = true
				out = append(out, b)
			}
		}
		if len(next) == 1 {
			return next[0], out, nil
		}
		cur = next
	}
}

// interior collects the names of the interior blocks under h (level l ≥ 1).
func interior(get Get, h Hash, l int, into map[Hash]bool) error {
	into[h] = true
	if l <= 1 {
		return nil
	}
	ents, err := fetch(get, h, tagNode)
	if err != nil {
		return err
	}
	for _, c := range ents {
		if err := interior(get, c, l-1, into); err != nil {
			return err
		}
	}
	return nil
}

// Walk calls fn for every block of the tree (each distinct block once per
// call; seen may be shared across calls to skip blocks already visited:
// the mark phase of a collector).
func Walk(get Get, root Hash, n int, seen map[Hash]bool, fn func(Hash, []byte)) error {
	if n <= 0 {
		return nil
	}
	var walk func(h Hash, l int) error
	walk = func(h Hash, l int) error {
		if seen[h] {
			return nil
		}
		seen[h] = true
		b, err := get(h)
		if err != nil {
			return err
		}
		tag, ents, err := Decode(h, b)
		if err != nil {
			return err
		}
		fn(h, b)
		if tag == tagLeaf || l == 0 {
			return nil
		}
		for _, c := range ents {
			if err := walk(c, l-1); err != nil {
				return err
			}
		}
		return nil
	}
	return walk(root, Depth(n)-1)
}

// LeafOf: the name of leaf li of list.
func LeafOf(list []Hash, li int) Hash {
	return encode(tagLeaf, list[li*Fanout:min((li+1)*Fanout, len(list))]).H
}

// LeafNames: the names of all leaves of list.
func LeafNames(list []Hash) []Hash {
	out := make([]Hash, (len(list)+Fanout-1)/Fanout)
	for i := range out {
		out[i] = LeafOf(list, i)
	}
	return out
}

// RootOfLeaves: the root name of a list whose leaves are named leaves.
func RootOfLeaves(leaves []Hash) Hash {
	if len(leaves) == 0 {
		return Zero
	}
	cur := leaves
	for len(cur) > 1 {
		var next []Hash
		for i := 0; i < len(cur); i += Fanout {
			next = append(next, encode(tagNode, cur[i:min(i+Fanout, len(cur))]).H)
		}
		cur = next
	}
	return cur[0]
}
