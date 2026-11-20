package metad

import (
	"fmt"
	"log"
	"sync"

	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// Compaction: the sweep rewrites live chunks whose pieces sit in many packs
// when that frees at least as many bytes as it writes.
//
// A file patched over many upload batches ends up with chunks whose pieces
// are spread over the packs of every batch that touched them (up to
// maxReusePacks), so a cold read of one is several GETs and pulls whole
// frames of other chunks' pieces. When the older versions are gone (no
// retained version names them), most of those packs hold bytes nobody
// reads, kept alive only by the few pieces the latest version still uses.
// Storing such a chunk whole again, in a fresh pack beside the other chunks
// of its file rewritten in the same run, makes its cold read one GET, as a
// fresh write is, and lets those packs go.
//
// A rewrite is chosen by groups. The candidates are reached chunks read from
// compactPacks or more packs; two candidates naming the same pack are in one
// group. A pack is freed by a group when every reached chunk naming it is a
// candidate of that group. A group is rewritten only when the packs it frees
// hold at least the bytes it writes, so a chunk still sharing its pieces with
// live chunks elsewhere (another version that is kept, a copy of the file)
// is never stored twice: dedupe is kept, and stored bytes do not grow. The
// packs go the usual way, once no recipe row names them.
//
// Rewritten chunks keep their names; only their recipe rows change (blind
// sets, as any writer's). A reader that took the old row reads the old
// packs, which stay until a later run finds them unnamed and a trash window
// has passed.

// compactPacks: a chunk read from this many packs is a candidate (a chunk
// stored whole is in one pack, or two when it straddles a pack boundary).
const compactPacks = 3

// compactBatch: chunks a rewrite batch takes (about a pack each), and
// compactPar the chunk reads it has in flight.
const (
	compactBatch = 64
	compactPar   = 16
)

func (w *sweeper) compact(deleted map[volfmt.SHA]bool) error {
	budget := w.cfg.RehomeBytes - w.st.RehomedBytes
	if w.cfg.DryRun || w.cfg.RehomeBytes < 0 || budget <= 0 || w.lost.Load() {
		return nil
	}
	todo, frees := w.compactPlan(deleted)
	w.st.CompactFrees = frees
	var used int64
	for a := 0; a < len(todo) && used < budget && !w.lost.Load(); a += compactBatch {
		part := todo[a:min(a+compactBatch, len(todo))]
		n, err := w.rewrite(part)
		used += n
		if err != nil {
			return fmt.Errorf("compact: %w", err)
		}
	}
	return nil
}

// compactPlan picks the chunks to rewrite (in walk order) and the bytes of
// the packs their rewrite frees.
func (w *sweeper) compactPlan(deleted map[volfmt.SHA]bool) ([]volfmt.SHA, int64) {
	live := func(h volfmt.SHA) bool {
		_, ok := w.recipes[h]
		return ok && !deleted[h]
	}
	packsOf := func(h volfmt.SHA) []volfmt.SHA {
		ps := w.recipePacks[h]
		if len(ps) < 2 {
			return ps
		}
		seen := make(map[volfmt.SHA]bool, len(ps))
		out := ps[:0:0]
		for _, p := range ps {
			if !seen[p] {
				seen[p] = true
				out = append(out, p)
			}
		}
		return out
	}
	// every reached chunk's recipe keeps its packs
	users := map[volfmt.SHA]int{}
	for h := range w.reach {
		if live(h) {
			for _, p := range packsOf(h) {
				users[p]++
			}
		}
	}
	// candidates, grouped by the packs they share (union-find)
	var cand []volfmt.SHA
	inCand := map[volfmt.SHA]bool{}
	for _, h := range w.order {
		if live(h) && !inCand[h] && len(packsOf(h)) >= compactPacks {
			inCand[h] = true
			cand = append(cand, h)
		}
	}
	if len(cand) == 0 {
		return nil, 0
	}
	parent := make([]int, len(cand))
	for i := range parent {
		parent[i] = i
	}
	var find func(int) int
	find = func(i int) int {
		for parent[i] != i {
			parent[i] = parent[parent[i]]
			i = parent[i]
		}
		return i
	}
	first := map[volfmt.SHA]int{} // pack -> a candidate naming it
	candUsers := map[volfmt.SHA]int{}
	for i, h := range cand {
		for _, p := range packsOf(h) {
			candUsers[p]++
			if j, ok := first[p]; ok {
				if a, b := find(i), find(j); a != b {
					parent[a] = b
				}
			} else {
				first[p] = i
			}
		}
	}
	cost := map[int]int64{}
	for i, h := range cand {
		cost[find(i)] += int64(w.recipeLens[h])
	}
	save := map[int]int64{}
	for p, i := range first {
		if candUsers[p] == users[p] {
			save[find(i)] += w.packs[p].size
		}
	}
	var out []volfmt.SHA
	var frees int64
	took := map[int]bool{}
	for i, h := range cand {
		g := find(i)
		if save[g] >= cost[g] && save[g] > 0 {
			out = append(out, h)
			if !took[g] {
				took[g] = true
				frees += save[g]
			}
		}
	}
	return out, frees
}

// rewrite reads chunks hs from S3 and stores each whole again, in fresh
// packs in the order given; it returns the bytes written.
func (w *sweeper) rewrite(hs []volfmt.SHA) (int64, error) {
	recs, err := w.cs.recipesGet(hs)
	if err != nil {
		return 0, err
	}
	cs := make([]*upChunk, len(hs))
	sem := make(chan struct{}, compactPar)
	var wg sync.WaitGroup
	for i, h := range hs {
		rec := recs[h]
		if rec == nil {
			continue // deleted since the walk
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(i int, h volfmt.SHA, rec []byte) {
			defer wg.Done()
			defer func() { <-sem }()
			sha := h.String()
			raw, _, err := w.cs.assembleRaw(sha, rec)
			if err != nil {
				log.Printf("metad sweep: compact %.12s: %v", sha, err)
				return
			}
			cs[i] = &upChunk{sha: sha, h: h, raw: raw, fresh: true}
		}(i, h, rec)
	}
	wg.Wait()
	var open []*upChunk
	var ohs []volfmt.SHA
	for _, c := range cs {
		if c != nil {
			open = append(open, c)
			ohs = append(ohs, c.h)
		}
	}
	if len(open) == 0 {
		return 0, nil
	}
	// claim them as any writer does: one the sweep is deleting (it is not
	// reached, so not ours) is left alone
	prev, _, err := w.cs.claimChunks(ohs)
	if err != nil {
		return 0, err
	}
	var todo []*upChunk
	for i, c := range open {
		if prev[i] != gsTomb {
			todo = append(todo, c)
		}
	}
	if len(todo) == 0 {
		return 0, nil
	}
	if err := w.cs.packChunks(todo); err != nil {
		return 0, err
	}
	var n int64
	for _, c := range todo {
		if c.done {
			w.st.Compacted++
			w.st.CompactBytes += int64(len(c.raw))
			n += int64(len(c.raw))
		}
	}
	return n, nil
}
