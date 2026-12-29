package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The off-host head of a `peer` mount's flush chain, and its fence
// (docs/internal/shared-volumes.md §4.4, milestone A; vold-flush-durability.md S2).
//
// Every durable flush at `peer` ends by creating one link object, create-only,
// at the next seq of its (mount, generation): the chain's head lives in object
// storage, not only in <data>/flushmf/ on a host that may be gone. Whoever
// replays the chain after a host loss first creates a seal link at the seq
// after the last flush. From then on the old host's next flush cannot create
// its link and fails with EIO, so it never acknowledges an fsync the replay
// did not see.

// FlushLink is one link object.
type FlushLink struct {
	V     int    `json:"v"`
	Kind  string `json:"kind"` // "flush" or "seal"
	Seq   int64  `json:"seq"`
	Head  string `json:"head,omitempty"`  // flush: the manifest's sha
	Epoch int    `json:"epoch,omitempty"` // flush: the manifest's epoch
	By    string `json:"by,omitempty"`    // seal: who sealed it (host, new mount generation)
}

const (
	linkFlush = "flush"
	linkSeal  = "seal"
)

// errFlushSealed is a flush that found its chain sealed: the mount's
// generation was replayed elsewhere, so this host must not acknowledge it.
var errFlushSealed = errors.New("vold: flush chain sealed by a replay; this mount's generation was taken over")

// ErrNoFlushChain refuses `peer` on a host whose object store keeps no flush
// chains: without a link nothing off the host names an acknowledged fsync, so
// no replay would find it after a host loss.
var ErrNoFlushChain = coded("fsync_unavailable", "this host's object store cannot record fsyncs off the host")

// putFlushLink records manifest head as seq of the mount's chain. A sealed
// chain answers errFlushSealed.
func (m *Mount) putFlushLink(ctx context.Context, seq uint64, head string, epoch int) error {
	cs, ok := m.d.cfg.Store.(volimg.FlushChainStore)
	if !ok {
		return ErrNoFlushChain
	}
	raw, err := json.Marshal(FlushLink{V: 1, Kind: linkFlush, Seq: int64(seq), Head: head, Epoch: epoch})
	if err != nil {
		return err
	}
	err = cs.PutFlushLink(ctx, m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation, int64(seq), raw)
	if errors.Is(err, volimg.ErrFlushLinkExists) {
		// Our own earlier attempt may have landed before an error reached us.
		if got, gerr := cs.GetFlushLink(ctx, m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation, int64(seq)); gerr == nil {
			var l FlushLink
			if json.Unmarshal(got, &l) == nil && l.Kind == linkFlush && l.Head == head {
				return nil
			}
		}
		return errFlushSealed
	}
	return err
}

// commitMarker is the body of a commit marker.
type commitMarker struct {
	V     int `json:"v"`
	Epoch int `json:"epoch"`
}

// putCommitMarker records that e's commit id is cut from epoch e.id, once,
// for a mount at peer with a store that keeps chains. A marker already there
// for the same epoch (an earlier try of this commit) is fine; one for
// another epoch, or a chain sealed by a replay, refuses the commit.
func (m *Mount) putCommitMarker(ctx context.Context, e *epoch) error {
	if m.durability() != DurabilityPeer || e.commitID == "" || e.id <= 0 {
		return nil
	}
	cs, ok := m.d.cfg.Store.(volimg.FlushChainStore)
	if !ok {
		return nil
	}
	raw, _ := json.Marshal(commitMarker{V: 1, Epoch: e.id})
	err := cs.PutFlushCommit(ctx, m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation, e.commitID, raw)
	if errors.Is(err, volimg.ErrFlushLinkExists) {
		got, gerr := cs.GetFlushCommit(ctx, m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation, e.commitID)
		var cm commitMarker
		if gerr == nil && json.Unmarshal(got, &cm) == nil && cm.Epoch == e.id {
			return nil
		}
		return fmt.Errorf("vold: commit %s of epoch %d: its marker names another epoch", e.commitID, e.id)
	}
	return err
}

// commitEpochOf reads which epoch of a generation a commit id was cut from.
func commitEpochOf(ctx context.Context, cs volimg.FlushChainStore, org, volumeID, mountID string, gen int, commitID string) (int, bool, error) {
	raw, err := cs.GetFlushCommit(ctx, org, volumeID, mountID, gen, commitID)
	if errors.Is(err, volimg.ErrNotFound) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	var cm commitMarker
	if err := json.Unmarshal(raw, &cm); err != nil {
		return 0, false, err
	}
	return cm.Epoch, true, nil
}

// dropFlushChain deletes a retired generation's chain in the background: its
// last commit has landed (or can never land), so nothing will replay it.
func (m *Mount) dropFlushChain() {
	if m.durability() != DurabilityPeer {
		return
	}
	cs, ok := m.d.cfg.Store.(volimg.FlushChainStore)
	if !ok {
		return
	}
	org, vol, mnt, gen := m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation
	go func() {
		ctx, cancel := context.WithTimeout(m.d.ctx, 2*time.Minute)
		defer cancel()
		if err := cs.DeleteFlushChain(ctx, org, vol, mnt, gen); err != nil {
			log.Printf("[vold] %s/g%d drop flush chain: %v", mnt, gen, err)
		}
	}()
}

// SealFlushChain seals one (mount, generation)'s chain and returns the link
// of its last flush (nil when it has none). It is safe to call again: a
// chain already sealed returns the same last flush.
func SealFlushChain(ctx context.Context, cs volimg.FlushChainStore, org, volumeID, mountID string, gen int, by string) (*FlushLink, error) {
	last, _, err := sealFlushChain(ctx, cs, org, volumeID, mountID, gen, by)
	return last, err
}

// sealFlushChain is SealFlushChain that also answers the seal's seq, which
// any prune of the chain must keep (an empty chain's too).
func sealFlushChain(ctx context.Context, cs volimg.FlushChainStore, org, volumeID, mountID string, gen int, by string) (last *FlushLink, sealSeq int64, err error) {
	for attempt := 0; attempt < 8; attempt++ {
		seqs, err := cs.ListFlushLinks(ctx, org, volumeID, mountID, gen)
		if err != nil {
			return nil, 0, err
		}
		var top int64
		if len(seqs) > 0 {
			top = seqs[len(seqs)-1]
		}
		if top > 0 {
			raw, err := cs.GetFlushLink(ctx, org, volumeID, mountID, gen, top)
			if err != nil {
				return nil, 0, err
			}
			var l FlushLink
			if err := json.Unmarshal(raw, &l); err != nil {
				return nil, 0, fmt.Errorf("flush link %d: %w", top, err)
			}
			if l.Kind == linkSeal {
				last, err := lastFlushBelow(ctx, cs, org, volumeID, mountID, gen, top)
				return last, top, err
			}
		}
		seal, _ := json.Marshal(FlushLink{V: 1, Kind: linkSeal, Seq: top + 1, By: by})
		err = cs.PutFlushLink(ctx, org, volumeID, mountID, gen, top+1, seal)
		if errors.Is(err, volimg.ErrFlushLinkExists) {
			continue // the old host flushed once more meanwhile: look again
		}
		if err != nil {
			return nil, 0, err
		}
		last, err := lastFlushBelow(ctx, cs, org, volumeID, mountID, gen, top+1)
		return last, top + 1, err
	}
	return nil, 0, fmt.Errorf("seal flush chain of %s g%d: the writer kept flushing", mountID, gen)
}

// lastFlushBelow is the newest flush link below seq (nil when none).
func lastFlushBelow(ctx context.Context, cs volimg.FlushChainStore, org, volumeID, mountID string, gen int, seq int64) (*FlushLink, error) {
	if seq <= 1 {
		return nil, nil
	}
	raw, err := cs.GetFlushLink(ctx, org, volumeID, mountID, gen, seq-1)
	if errors.Is(err, volimg.ErrNotFound) {
		// Pruned down to its seal (pruneSealedChains): a later generation
		// took it over and committed it, so it holds nothing to replay.
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var l FlushLink
	if err := json.Unmarshal(raw, &l); err != nil {
		return nil, fmt.Errorf("flush link %d: %w", seq-1, err)
	}
	if l.Kind != linkFlush {
		return nil, fmt.Errorf("flush link %d is a %s, not a flush", seq-1, l.Kind)
	}
	return &l, nil
}

// ReplayFlushChain seals a lost mount generation's chain and returns its
// manifests oldest first (none when it never flushed at `peer`). get reads a
// manifest object by sha (the L2, then the store).
func ReplayFlushChain(ctx context.Context, cs volimg.FlushChainStore, get func(sha string) ([]byte, error), org, volumeID, mountID string, gen int, by string) ([]*FlushManifest, error) {
	return replayFlushChain(ctx, cs, get, org, volumeID, mountID, gen, by, 0)
}

// replayFlushChain is ReplayFlushChain over a commit of epoch after (> 0):
// it reads only the manifests of newer epochs, the ones RebuildFromFlushes
// lays over that commit, and none when the last flush is of that epoch or
// an older one. The manifests a commit holds may be gone from the L2.
func replayFlushChain(ctx context.Context, cs volimg.FlushChainStore, get func(sha string) ([]byte, error), org, volumeID, mountID string, gen int, by string, after int) ([]*FlushManifest, error) {
	last, err := SealFlushChain(ctx, cs, org, volumeID, mountID, gen, by)
	if err != nil || last == nil {
		return nil, err
	}
	if after > 0 && last.Epoch > 0 && last.Epoch <= after {
		return nil, nil
	}
	mfs, err := loadFlushManifests(last.Head, after, get)
	if err != nil {
		return nil, err
	}
	if n := len(mfs); n == 0 || int64(mfs[n-1].Seq) != last.Seq {
		return nil, fmt.Errorf("flush chain of %s g%d: head link %d names a manifest chain that ends elsewhere", mountID, gen, last.Seq)
	}
	return mfs, nil
}
