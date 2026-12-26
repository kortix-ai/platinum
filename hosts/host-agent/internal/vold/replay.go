package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The start of an fsync-class mount after its previous generation was lost
// (docs/internal/shared-volumes.md §4.4, milestone A2; S2 in
// vold-flush-durability.md).
//
// The control plane names the previous generation in VolMount.Replay. Before
// the new generation's device exists, Open seals that generation's flush chain
// (flushchain.go), loads its manifests, and rebuilds the image the last
// acknowledged flush saw on top of the head commit. Every block that differs
// is written into the new generation's first epoch, and one durable flush at
// `peer` puts them in the new generation's own chain before the guest boots:
// a second host loss before the next commit replays them from there.
//
// After a clean stop the chain adds nothing past head (every manifest is of an
// epoch the final commit holds), so the replay costs a listing and a seal PUT.

// FlushReplay names the mount generation whose chain a start replays, and
// how far back to look when that generation never acknowledged a flush.
//
// The generation before a start is not always the one holding the
// acknowledged flushes: a start that failed before its host opened the
// generation leaves it empty, and the next start re-points past it. So the
// replay walks from Generation down to Floor and takes the newest generation
// whose chain has any link:
//
//   - A generation that acknowledged an fsync has a flush link.
//   - A generation that replayed blocks wrote its own durable flush before
//     its guest booted, so its chain holds what it took over.
//   - A generation with no link acknowledged nothing and took nothing over
//     durably (a replay that crashed before its flush): the one below it
//     still holds the flushes, and sealing it again is harmless.
//
// A chain a later generation already took into a commit is never laid over
// it: the head is not one of that chain's commits (replayBaseEpoch).
type FlushReplay struct {
	MountID    string `json:"mountId"`
	Generation int    `json:"generation"`
	// Floor is the lowest generation to look at (the generation that cut the
	// head commit, when this mount cut it). 0: Generation only.
	Floor int `json:"floor,omitempty"`
	// Strict: nobody chose to put the head in place of what the mount wrote,
	// so a chain that does not fit it refuses the open. Not set after a user
	// restored the volume: the head is then the version they asked for, and
	// the flushes it replaced are not laid over it.
	Strict bool `json:"strict,omitempty"`
	// LastCommit is the newest commit this mount cut on the head's history. A
	// chain with no flush past it lost nothing, whatever the head is now (a
	// file written through the API after a clean stop).
	LastCommit string `json:"lastCommit,omitempty"`
}

// ErrCodeReplayIncomplete refuses an open that cannot give the guest every
// flush the lost generation acknowledged.
const ErrCodeReplayIncomplete = "replay_incomplete"

// replayRefused is that refusal: why, and what to do about it. The chain stays
// as it is, so refusing loses nothing.
func (m *Mount) replayRefused(why, instead string) error {
	err := &CodedError{Code: ErrCodeReplayIncomplete, Msg: fmt.Sprintf("the start of volume %s is refused: %s. %s", m.st.VolumeID, why, instead)}
	m.d.alert("vold.replay_refused", err, map[string]string{"mountId": m.st.MountID, "volumeId": m.st.VolumeID})
	return err
}

// takenOver reports whether a generation after gen, up to the last one
// started, made the head commit: it replayed gen's chain before its guest
// booted, so the head holds it.
func takenOver(ctx context.Context, cs volimg.FlushChainStore, org, volumeID string, r *FlushReplay, gen int, head string) (bool, error) {
	for g := r.Generation; g > gen; g-- {
		if _, found, err := commitEpochOf(ctx, cs, org, volumeID, r.MountID, g, head); err != nil || found {
			return found, err
		}
	}
	return false, nil
}

// sealedChain is one generation a replay sealed, and the link pruning keeps:
// its seal, whether the chain was taken over or empty (0 only in records an
// older daemon wrote, which are never pruned).
type sealedChain struct {
	Gen  int   `json:"gen"`
	Keep int64 `json:"keep,omitempty"`
}

// replayWalkBatch is how many generations a replay looks at together once the
// newest held no flush. A volume restarted many times without a write has as
// many empty generations above its last commit, and one at a time their
// listings would be the time its start takes.
const replayWalkBatch = 32

// replaySource is the newest generation in [r.Floor, r.Generation] whose
// chain holds a flush. Each generation is sealed as it is looked at (a seal is
// idempotent), so a host that opens one late can never acknowledge a flush.
// A chain that holds only a seal (an earlier replay walked past it) counts as
// empty. found is false when no chain in range holds a flush: every one was
// looked at. A walk that runs out of time is an error, never "nothing found".
func replaySource(ctx context.Context, cs volimg.FlushChainStore, org, volumeID string, r *FlushReplay, by string) (gen int, found bool, sealed []sealedChain, err error) {
	floor := r.Floor
	if floor <= 0 || floor > r.Generation {
		floor = r.Generation
	}
	type look struct {
		last *FlushLink
		seal int64
		err  error
	}
	for top, n := r.Generation, 1; top >= floor; top, n = top-n, replayWalkBatch {
		looks := make([]look, min(n, top-floor+1))
		var wg sync.WaitGroup
		for i := range looks {
			wg.Add(1)
			go func() {
				defer wg.Done()
				l := &looks[i]
				l.last, l.seal, l.err = sealFlushChain(ctx, cs, org, volumeID, r.MountID, top-i, by)
			}()
		}
		wg.Wait()
		// Newest first: what is below the one found does not matter.
		for i, l := range looks {
			g := top - i
			if l.err != nil {
				return 0, false, sealed, fmt.Errorf("seal %s g%d: %w", r.MountID, g, l.err)
			}
			// Every prune keeps the seal, an empty chain's too: the generation
			// may be open on a lost host that never flushed, and without its
			// seal that host's first flush would be acknowledged.
			sealed = append(sealed, sealedChain{Gen: g, Keep: l.seal})
			if l.last != nil {
				return g, true, sealed, nil
			}
		}
		if err := ctx.Err(); err != nil {
			return 0, false, sealed, fmt.Errorf("stopped below %s g%d: %w", r.MountID, top, err)
		}
	}
	return 0, false, sealed, nil
}

// noteSealedChains records the chains a replay sealed, for pruneSealedChains.
func (m *Mount) noteSealedChains(sealed []sealedChain) {
	if len(sealed) == 0 {
		return
	}
	m.stMu.Lock()
	m.st.SealedChains = append(m.st.SealedChains, sealed...)
	_ = m.saveStateLocked()
	m.stMu.Unlock()
}

// pruneSealedChains removes what this generation's replay sealed, once a
// commit of this generation is head: the head holds everything it took over,
// so no later replay needs those chains. Runs in the background; a failure
// keeps the record, and the next commit tries again.
func (m *Mount) pruneSealedChains() {
	cs, ok := m.d.cfg.Store.(volimg.FlushChainStore)
	if !ok || !m.pruning.CompareAndSwap(false, true) {
		return
	}
	m.stMu.Lock()
	todo := append([]sealedChain(nil), m.st.SealedChains...)
	m.stMu.Unlock()
	if len(todo) == 0 {
		m.pruning.Store(false)
		return
	}
	org, vol, mnt := m.org(), m.st.VolumeID, m.st.MountID
	go func() {
		defer m.pruning.Store(false)
		ctx, cancel := context.WithTimeout(m.d.ctx, 2*time.Minute)
		defer cancel()
		done := map[int]bool{}
		for _, c := range todo {
			if c.Keep <= 0 {
				// Recorded without its seal's seq (an older daemon): a prune
				// with nothing to keep would delete the seal. Leave the chain.
				done[c.Gen] = true
				continue
			}
			if err := cs.PruneFlushChain(ctx, org, vol, mnt, c.Gen, c.Keep); err != nil {
				log.Printf("[vold] %s: prune the flush chain of g%d: %v", m.key(), c.Gen, err)
				continue
			}
			done[c.Gen] = true
		}
		m.stMu.Lock()
		defer m.stMu.Unlock()
		if m.gone.Load() {
			// Retired meanwhile: its directory was moved away, and a later
			// mount of the generation may already hold the path.
			return
		}
		kept := m.st.SealedChains[:0]
		for _, c := range m.st.SealedChains {
			if !done[c.Gen] {
				kept = append(kept, c)
			}
		}
		if len(kept) == 0 {
			kept = nil
		}
		m.st.SealedChains = kept
		_ = m.saveStateLocked()
	}()
}

// replayDone records that the generation holds everything its replay owed it.
func (m *Mount) replayDone() error {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	m.st.Replaying = false
	return m.saveStateLocked()
}

// dropUnreplayed removes a generation whose replay did not finish: it failed,
// or the daemon died in it. No guest saw it, and the lost generation's chain
// still holds everything, so an open starts over from there. Loaded as it is,
// it would boot the guest without flushes that were acknowledged.
func dropUnreplayed(dir string) error {
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var st mountState
	if json.Unmarshal(b, &st) != nil || !st.Replaying {
		return nil // its caller reads the state again and judges it
	}
	log.Printf("[vold] %s: its replay did not finish; dropping it", dir)
	return os.RemoveAll(dir)
}

// replayTimeout bounds the whole replay: listing, seal, manifests, blocks
// and the durable flush. A replay that cannot finish fails the open, so the
// guest never boots on less than it was promised.
const replayTimeout = 3 * time.Minute

// ReplayResult says what a replay did.
type ReplayResult struct {
	Generation int    `json:"generation,omitempty"`
	Manifests  int    `json:"manifests"`
	Blocks     int    `json:"blocks"`
	BaseEpoch  int    `json:"baseEpoch"`
	Skipped    string `json:"skipped,omitempty"`
}

// replayBaseEpoch is the newest epoch of the lost generation that the head
// commit already holds: 0 when head is the commit the generation opened on.
// ok is false when head is neither, i.e. head moved by other means (a
// restore, a fork) and the chain must not be laid over it.
func replayBaseEpoch(mfs []*FlushManifest, headCommitID string) (epoch int, ok bool) {
	if len(mfs) == 0 {
		return 0, true
	}
	best := -1
	for _, mf := range mfs {
		for e, c := range mf.Epochs {
			if c == headCommitID && e > best {
				best = e
			}
		}
	}
	if best >= 0 {
		return best, true
	}
	if mfs[0].BaseCommitID == headCommitID {
		return 0, true
	}
	return 0, false
}

// replayLostGeneration runs the replay on a freshly created mount.
func (m *Mount) replayLostGeneration(ctx context.Context, r *FlushReplay) (ReplayResult, error) {
	var res ReplayResult
	if r == nil || r.Generation <= 0 || !m.st.writable() {
		res.Skipped = "no generation, or a read-only mount"
		return res, nil
	}
	cs, ok := m.d.cfg.Store.(volimg.FlushChainStore)
	if !ok {
		return res, m.replayRefused("this host cannot read what the last one acknowledged (its object store keeps no flush chains)", "Start it on a host that can")
	}
	ctx, cancel := context.WithTimeout(ctx, replayTimeout)
	defer cancel()
	org := m.org()
	get := func(sha string) ([]byte, error) {
		if m.d.l2.c != nil {
			// getObject: a manifest is smaller than a block.
			if b, err := m.d.l2.getObject(ctx, org, sha); err == nil {
				return b, nil
			}
		}
		return m.d.cfg.Store.Get(ctx, org, sha)
	}
	by := fmt.Sprintf("%s/g%d", m.st.MountID, m.st.Generation)
	gen, found, sealed, err := replaySource(ctx, cs, org, m.st.VolumeID, r, by)
	m.noteSealedChains(sealed)
	if err != nil {
		return res, fmt.Errorf("replay: %w", err)
	}
	if !found {
		return res, nil
	}
	res.Generation = gen
	// The head's commit marker first: the manifests of the epochs it holds
	// are not read (the L2 may no longer have them).
	headEpoch, headFound, err := commitEpochOf(ctx, cs, org, m.st.VolumeID, r.MountID, gen, m.st.BaseCommitID)
	if err != nil {
		return res, fmt.Errorf("replay: the head's commit marker: %w", err)
	}
	after := 0
	if headFound {
		after = headEpoch
	} else if r.LastCommit != "" {
		if after, _, err = commitEpochOf(ctx, cs, org, m.st.VolumeID, r.MountID, gen, r.LastCommit); err != nil {
			return res, fmt.Errorf("replay: the last commit's marker: %w", err)
		}
	}
	mfs, err := replayFlushChain(ctx, cs, get, org, m.st.VolumeID, r.MountID, gen, by, after)
	if err != nil {
		return res, fmt.Errorf("replay %s g%d: %w", r.MountID, gen, err)
	}
	res.Manifests = len(mfs)
	if len(mfs) == 0 {
		return res, nil
	}
	ls := m.ls.Load()
	base := ls.base
	be, ok := replayBaseEpoch(mfs, m.st.BaseCommitID)
	if headFound {
		be, ok = headEpoch, true
	}
	if !ok {
		res.Skipped = fmt.Sprintf("head %s is not a commit of generation %d", m.st.BaseCommitID, gen)
		taken, err := takenOver(ctx, cs, org, m.st.VolumeID, r, gen, m.st.BaseCommitID)
		if err != nil {
			return res, fmt.Errorf("replay: who made the head: %w", err)
		}
		if r.Strict && !taken {
			return res, m.replayRefused(fmt.Sprintf("generation %d acknowledged writes that the head %s does not hold, and they do not fit on it", gen, m.st.BaseCommitID),
				"They are kept. To start without them, restore the volume to a version, or fork it")
		}
		if gen < r.Generation {
			// Found by walking past empty generations: a later generation
			// took this chain over and committed it (its own chain was
			// retired after a clean stop). Nothing is lost.
			log.Printf("[vold] %s: %s; a later generation already committed it", m.key(), res.Skipped)
			return res, nil
		}
		m.d.alert("vold.replay_skipped", fmt.Errorf("vold: %s: %s; its flushes after the last commit are not laid over it", m.key(), res.Skipped), map[string]string{"mountId": m.st.MountID, "volumeId": m.st.VolumeID})
		return res, nil
	}
	res.BaseEpoch = be
	next, err := RebuildFromFlushes(base, be, mfs)
	if err != nil {
		return res, err
	}
	zero := make([]byte, BlockSize)
	var changed []int64
	next.EachChanged(base, func(blk int64, _, _ Sha) { changed = append(changed, blk) })
	for _, blk := range changed {
		data := zero
		if s := next.At(blk); !s.IsZero() {
			b, err := get(s.String())
			if err != nil {
				return res, fmt.Errorf("replay block %d (%s): %w", blk, s.String()[:12], err)
			}
			if sum(b) != s {
				return res, fmt.Errorf("replay block %d: content does not hash to %s", blk, s.String()[:12])
			}
			data = b
		}
		if err := m.writeAt(ctx, data, int64(blk)*BlockSize); err != nil {
			return res, fmt.Errorf("replay block %d: %w", blk, err)
		}
		res.Blocks++
	}
	if res.Blocks > 0 && m.durability() == DurabilityPeer {
		if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
			return res, fmt.Errorf("replay: the new generation's durable flush: %w", err)
		}
	}
	log.Printf("[vold] %s replayed %s g%d: %d manifests over epoch %d, %d blocks", m.key(), r.MountID, gen, res.Manifests, be, res.Blocks)
	return res, nil
}
