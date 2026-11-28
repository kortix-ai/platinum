package clist

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"math/rand"
	"testing"
)

type store map[Hash][]byte

func (s store) get(h Hash) ([]byte, error) {
	b, ok := s[h]
	if !ok {
		return nil, fmt.Errorf("missing %s", h)
	}
	return b, nil
}

func (s store) put(bs []Block) {
	for _, b := range bs {
		s[b.H] = b.B
	}
}

func name(i int, salt string) Hash {
	var b [8]byte
	binary.LittleEndian.PutUint64(b[:], uint64(i))
	return sha256.Sum256(append([]byte(salt), b[:]...))
}

func mk(n int, salt string) []Hash {
	l := make([]Hash, n)
	for i := range l {
		l[i] = name(i, salt)
	}
	return l
}

func eq(t *testing.T, got, want []Hash) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("len %d, want %d", len(got), len(want))
	}
	for i := range got {
		if got[i] != want[i] {
			t.Fatalf("entry %d differs", i)
		}
	}
}

func TestBuildRange(t *testing.T) {
	for _, n := range []int{1, 2, Fanout - 1, Fanout, Fanout + 1, 3*Fanout + 7, Fanout*Fanout + 5} {
		st := store{}
		l := mk(n, "a")
		root, bs := Build(l)
		st.put(bs)
		all, err := Range(st.get, root, n, 0, n)
		if err != nil {
			t.Fatalf("n=%d: %v", n, err)
		}
		eq(t, all, l)
		for _, r := range [][2]int{{0, 1}, {n - 1, n}, {n / 2, min(n, n/2+Fanout+3)}} {
			got, err := Range(st.get, root, n, r[0], r[1])
			if err != nil {
				t.Fatal(err)
			}
			eq(t, got, l[r[0]:r[1]])
		}
		lv, err := Leaves(st.get, root, n)
		if err != nil || len(lv) != (n+Fanout-1)/Fanout {
			t.Fatalf("n=%d leaves %d %v", n, len(lv), err)
		}
	}
}

// A patch gives the same root as building the patched list from scratch,
// and writes only the changed leaf plus the interior path.
func TestPatchEqualsRebuild(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	for _, tc := range []struct{ oldN, newN, edits int }{
		{40 * Fanout, 40 * Fanout, 1},
		{40 * Fanout, 40 * Fanout, 30},
		{200 * Fanout, 200 * Fanout, 1},
		{5, 3 * Fanout, 2},            // grow
		{3*Fanout + 9, Fanout + 1, 1}, // shrink
		{0, 2 * Fanout, 5},            // no base
		{Fanout*Fanout + 3, Fanout*Fanout + 3, 1},
		{Fanout + 1, Fanout + 1, 0}, // nothing
	} {
		st := store{}
		old := mk(tc.oldN, "o")
		oldRoot, bs := Build(old)
		st.put(bs)
		want := make([]Hash, tc.newN)
		copy(want, old)
		var ents []Ent
		for i := 0; i < tc.edits; i++ {
			e := Ent{I: rng.Intn(tc.newN), H: name(rng.Int(), "e")}
			ents = append(ents, e)
			want[e.I] = e.H
		}
		root, nb, err := Patch(st.get, oldRoot, tc.oldN, tc.newN, ents)
		if err != nil {
			t.Fatalf("%+v: %v", tc, err)
		}
		if wr := Root(want); root != wr {
			t.Fatalf("%+v: patch root != rebuilt root", tc)
		}
		st.put(nb)
		got, err := Range(st.get, root, tc.newN, 0, tc.newN)
		if err != nil {
			t.Fatal(err)
		}
		eq(t, got, want)
		if tc.oldN == tc.newN && tc.edits == 1 {
			if d := Depth(tc.newN); len(nb) != d {
				t.Fatalf("%+v: %d new blocks, want %d (leaf + interior path)", tc, len(nb), d)
			}
		}
		if tc.edits == 0 && tc.oldN == tc.newN && (len(nb) != 0 || root != oldRoot) {
			t.Fatalf("empty patch wrote %d blocks", len(nb))
		}
	}
}

// Versions and copies share unchanged blocks: a 1-entry edit of a 40-leaf
// list keeps 39 leaves.
func TestSharing(t *testing.T) {
	st := store{}
	n := 40 * Fanout
	l := mk(n, "s")
	r1, bs := Build(l)
	st.put(bs)
	r2, nb, err := Patch(st.get, r1, n, n, []Ent{{I: 20 * Fanout, H: name(9, "x")}})
	if err != nil {
		t.Fatal(err)
	}
	st.put(nb)
	a, _ := Leaves(st.get, r1, n)
	b, _ := Leaves(st.get, r2, n)
	same := 0
	for i := range a {
		if a[i] == b[i] {
			same++
		}
	}
	if same != 39 || len(nb) != 2 {
		t.Fatalf("shared %d leaves, new blocks %d", same, len(nb))
	}
	if r3 := Root(mk(n, "s")); r3 != r1 {
		t.Fatal("equal lists must have equal roots")
	}
	// holes: an all-hole leaf is one block for any file
	h1, b1 := Build(make([]Hash, 3*Fanout))
	if len(b1) != 4 || b1[0].H != b1[1].H {
		t.Fatalf("hole leaves should be identical blocks")
	}
	_ = h1
}

func TestDecodeRejects(t *testing.T) {
	_, bs := Build(mk(3, "d"))
	b := append([]byte(nil), bs[0].B...)
	b[5] ^= 1
	if _, _, err := Decode(bs[0].H, b); err == nil {
		t.Fatal("tampered block accepted")
	}
	st := store{}
	if _, err := Range(st.get, bs[0].H, 3, 0, 3); err == nil {
		t.Fatal("missing block not reported")
	}
}

func TestWalk(t *testing.T) {
	st := store{}
	n := 3*Fanout + 1
	r1, bs := Build(mk(n, "w"))
	st.put(bs)
	r2, nb, _ := Patch(st.get, r1, n, n, []Ent{{I: 1, H: name(1, "z")}})
	st.put(nb)
	seen := map[Hash]bool{}
	c := 0
	Walk(st.get, r1, n, seen, func(Hash, []byte) { c++ })
	Walk(st.get, r2, n, seen, func(Hash, []byte) { c++ })
	if c != len(st) {
		t.Fatalf("walked %d blocks, stored %d", c, len(st))
	}
}

func TestRootOfLeaves(t *testing.T) {
	for _, n := range []int{1, Fanout, Fanout + 1, 5*Fanout + 3} {
		l := mk(n, "r")
		if RootOfLeaves(LeafNames(l)) != Root(l) {
			t.Fatalf("n=%d: root of leaves differs", n)
		}
	}
}
