package vold

import (
	"context"
	"fmt"
	"log"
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

// FlushReplay names the mount generation whose chain a start replays.
type FlushReplay struct {
	MountID    string `json:"mountId"`
	Generation int    `json:"generation"`
}

// replayTimeout bounds the whole replay: listing, seal, manifests, blocks
// and the durable flush. A replay that cannot finish fails the open, so the
// guest never boots on less than it was promised.
const replayTimeout = 3 * time.Minute

// ReplayResult says what a replay did.
type ReplayResult struct {
	Manifests int    `json:"manifests"`
	Blocks    int    `json:"blocks"`
	BaseEpoch int    `json:"baseEpoch"`
	Skipped   string `json:"skipped,omitempty"`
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
	cs, ok := m.d.cfg.Store.(volimg.FlushChainStore)
	if !ok || r == nil || r.Generation <= 0 || !m.st.writable() {
		res.Skipped = "no chain store, no generation, or a read-only mount"
		return res, nil
	}
	ctx, cancel := context.WithTimeout(ctx, replayTimeout)
	defer cancel()
	org := m.org()
	get := func(sha string) ([]byte, error) {
		if m.d.l2.c != nil {
			if b, err := m.d.l2.get(ctx, org, sha); err == nil {
				return b, nil
			}
		}
		return m.d.cfg.Store.Get(ctx, org, sha)
	}
	by := fmt.Sprintf("%s/g%d", m.st.MountID, m.st.Generation)
	mfs, err := ReplayFlushChain(ctx, cs, get, org, m.st.VolumeID, r.MountID, r.Generation, by)
	if err != nil {
		return res, fmt.Errorf("replay %s g%d: %w", r.MountID, r.Generation, err)
	}
	res.Manifests = len(mfs)
	if len(mfs) == 0 {
		return res, nil
	}
	ls := m.ls.Load()
	base := ls.base
	be, ok := replayBaseEpoch(mfs, m.st.BaseCommitID)
	if e, found, err := commitEpochOf(ctx, cs, org, m.st.VolumeID, r.MountID, r.Generation, m.st.BaseCommitID); err != nil {
		return res, fmt.Errorf("replay: the head's commit marker: %w", err)
	} else if found {
		be, ok = e, true
	}
	if !ok {
		res.Skipped = fmt.Sprintf("head %s is not a commit of generation %d", m.st.BaseCommitID, r.Generation)
		m.d.alert("vold.replay_skipped", fmt.Errorf("vold: %s: %s; its flushes after the last commit are not laid over it", m.key(), res.Skipped), map[string]string{"mountId": m.st.MountID, "volumeId": m.st.VolumeID})
		return res, nil
	}
	res.BaseEpoch = be
	next, err := RebuildFromFlushes(base, be, mfs)
	if err != nil {
		return res, err
	}
	zero := make([]byte, BlockSize)
	for blk := range next.Blocks {
		if blk < len(base.Blocks) && next.Blocks[blk] == base.Blocks[blk] {
			continue
		}
		data := zero
		if s := next.Blocks[blk]; !s.IsZero() {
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
	log.Printf("[vold] %s replayed %s g%d: %d manifests over epoch %d, %d blocks", m.key(), r.MountID, r.Generation, res.Manifests, be, res.Blocks)
	return res, nil
}
