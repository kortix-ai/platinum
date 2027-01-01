package regionalcache

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"os"
	"sort"
	"sync"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// Node-to-node replication, driven by the liveset. Two jobs, one pass:
//
//   - Handoff. After a ring change a node can hold live chunks it is no longer
//     among the first two nodes for, which are the only nodes a host reads.
//     It copies each to the node that now owns it (asking /v1/has first) and
//     only then marks it handed off, which is what lets eviction take it
//     before live data that is still this node's to serve. Until a copy is
//     confirmed it stays in its live rank, so a reshard never turns a live
//     chunk into a candidate for early eviction.
//   - Re-replication. Templates (and demoted chunks) are kept on both nodes a
//     host reads. When one of them is new or lost its copy, the surviving copy
//     is pushed to it.
//
// Only chunks the current liveset stamped live are considered, so the pass
// never spends a peer's write slots on data nothing references. It is bounded
// by a small worker pool and by the peers' own write admission; a refusal is
// counted and retried on the next pass.

// readNodes is how many nodes of a chunk's rendezvous order a host reads
// (Client's default MaxReadNodes).
const readNodes = 2

// replicationWorkers bounds the PUTs one pass has in flight.
const replicationWorkers = 4

// PeerRing is the region's ring as this node sees it.
type PeerRing interface {
	Order(sha string) []string
	Has(ctx context.Context, node string, shas []string) ([]string, error)
	PutTo(ctx context.Context, node, sha string, blob []byte, class string) error
}

// ReplicationResult is what one pass did.
type ReplicationResult struct {
	Considered  int
	AlreadyHeld int
	Copied      int
	HandedOff   int
	Failed      int
}

// Process totals, for /metrics.
var replicationCopied, replicationHandedOff, replicationFailed atomic.Uint64

func copiesFor(class string) int {
	if class == chunkclass.Template || class == chunkclass.Demote {
		return 2
	}
	return 1
}

type replCandidate struct {
	sha     string
	class   string
	targets []string
	handoff bool
}

// Replicate runs one pass. self is this node's endpoint as the ring names it.
func (s *Store) Replicate(ctx context.Context, ring PeerRing, self string) (ReplicationResult, error) {
	var res ReplicationResult
	epoch := s.currentLivesetEpoch()
	if epoch == 0 || ring == nil || self == "" {
		return res, nil // nothing is known live, or no ring to replicate to
	}
	for q := 0; q < livesetShards; q++ {
		if err := ctx.Err(); err != nil {
			return res, err
		}
		cands := s.replicationCandidates(q, epoch, ring, self)
		res.Considered += len(cands)
		if err := s.replicateShard(ctx, ring, cands, &res); err != nil {
			return res, err
		}
	}
	return res, nil
}

func (s *Store) replicationCandidates(q int, epoch uint32, ring PeerRing, self string) []replCandidate {
	type held struct {
		sha, class string
		handedTo   uint64
	}
	var live []held
	for _, it := range s.collectShard(q) {
		s.mu.Lock()
		e, ok := s.entries[it.item.sha]
		s.mu.Unlock()
		if !ok || e.liveEpoch != epoch {
			continue
		}
		class := chunkclass.Name(int(e.class))
		if class == chunkclass.Vol {
			continue
		}
		live = append(live, held{it.item.sha, class, e.handedTo})
	}
	var out []replCandidate
	for _, h := range live {
		order := ring.Order(h.sha)
		pos := -1
		for i, n := range order {
			if n == self {
				pos = i
				break
			}
		}
		owned := pos >= 0 && pos < readNodes
		want := min(copiesFor(h.class), len(order))
		var targets []string
		for i := 0; i < want; i++ {
			if i != pos {
				targets = append(targets, order[i])
			}
		}
		if h.handedTo != 0 {
			if !owned && h.handedTo == ownersKey(targets) {
				continue // already with its current owners
			}
			// The ring moved back, or picked owners that never confirmed a
			// copy: live again until the new owners do.
			s.setHandedOff(h.sha, 0)
		}
		if owned && copiesFor(h.class) < 2 {
			continue // its one copy is here, where hosts read it
		}
		if len(targets) == 0 {
			continue
		}
		out = append(out, replCandidate{sha: h.sha, class: h.class, targets: targets, handoff: !owned})
	}
	return out
}

func (s *Store) replicateShard(ctx context.Context, ring PeerRing, cands []replCandidate, res *ReplicationResult) error {
	// One /v1/has per target node per batch, then copy only what is missing.
	byTarget := map[string][]int{}
	for i, c := range cands {
		for _, t := range c.targets {
			byTarget[t] = append(byTarget[t], i)
		}
	}
	confirmed := make([]int, len(cands)) // targets holding the chunk
	var mu sync.Mutex
	for target, idx := range byTarget {
		for start := 0; start < len(idx); start += MaxHintBatch {
			batch := idx[start:min(start+MaxHintBatch, len(idx))]
			shas := make([]string, len(batch))
			for k, i := range batch {
				shas[k] = cands[i].sha
			}
			heldList, err := ring.Has(ctx, target, shas)
			if err != nil {
				res.Failed += len(batch)
				replicationFailed.Add(uint64(len(batch)))
				continue
			}
			heldSet := make(map[string]struct{}, len(heldList))
			for _, h := range heldList {
				heldSet[h] = struct{}{}
			}
			work := make(chan int)
			var wg sync.WaitGroup
			for w := 0; w < replicationWorkers; w++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for i := range work {
						err := s.copyTo(ctx, ring, target, cands[i])
						mu.Lock()
						if err == nil {
							confirmed[i]++
							res.Copied++
							replicationCopied.Add(1)
						} else {
							res.Failed++
							replicationFailed.Add(1)
						}
						mu.Unlock()
					}
				}()
			}
			for _, i := range batch {
				if _, ok := heldSet[cands[i].sha]; ok {
					confirmed[i]++
					res.AlreadyHeld++
					continue
				}
				select {
				case work <- i:
				case <-ctx.Done():
				}
			}
			close(work)
			wg.Wait()
			if err := ctx.Err(); err != nil {
				return err
			}
		}
	}
	for i, c := range cands {
		if c.handoff && confirmed[i] == len(c.targets) {
			s.setHandedOff(c.sha, ownersKey(c.targets))
			res.HandedOff++
			replicationHandedOff.Add(1)
		}
	}
	return nil
}

func (s *Store) copyTo(ctx context.Context, ring PeerRing, target string, c replCandidate) error {
	blob, err := s.readRaw(c.sha)
	if err != nil {
		return err
	}
	return ring.PutTo(ctx, target, c.sha, blob, c.class)
}

// readRaw reads an object's stored bytes without counting it as a read: a
// replication copy is not a host being served.
func (s *Store) readRaw(sha string) ([]byte, error) {
	path, err := s.chunkPath(sha)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	defer f.Close()
	blob, err := io.ReadAll(io.LimitReader(f, s.maxObjectBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(blob)) > s.maxObjectBytes || len(blob) == 0 {
		return nil, fmt.Errorf("regional cache: stored object %s has invalid size %d", sha, len(blob))
	}
	return blob, nil
}

// ownersKey names the set of nodes a handoff was confirmed by. Never 0.
func ownersKey(targets []string) uint64 {
	sorted := append([]string(nil), targets...)
	sort.Strings(sorted)
	h := fnv.New64a()
	for _, t := range sorted {
		_, _ = h.Write([]byte(t))
		_, _ = h.Write([]byte{0})
	}
	if k := h.Sum64(); k != 0 {
		return k
	}
	return 1
}

func (s *Store) setHandedOff(sha string, to uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.entries[sha]
	if !ok {
		return
	}
	e.handedTo = to
	s.rerankLocked(&e)
	s.entries[sha] = e
}

// ReplicationTotals are the process totals since start.
func ReplicationTotals() (copied, handedOff, failed uint64) {
	return replicationCopied.Load(), replicationHandedOff.Load(), replicationFailed.Load()
}
