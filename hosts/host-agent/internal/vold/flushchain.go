package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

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

// putFlushLink records manifest head as seq of the mount's chain, when the
// store keeps chains. A sealed chain answers errFlushSealed.
func (m *Mount) putFlushLink(ctx context.Context, seq uint64, head string, epoch int) error {
	cs, ok := m.d.cfg.Store.(volimg.FlushChainStore)
	if !ok {
		return nil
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

// SealFlushChain seals one (mount, generation)'s chain and returns the link
// of its last flush (nil when it has none). It is safe to call again: a
// chain already sealed returns the same last flush.
func SealFlushChain(ctx context.Context, cs volimg.FlushChainStore, org, volumeID, mountID string, gen int, by string) (*FlushLink, error) {
	for attempt := 0; attempt < 8; attempt++ {
		seqs, err := cs.ListFlushLinks(ctx, org, volumeID, mountID, gen)
		if err != nil {
			return nil, err
		}
		var top int64
		if len(seqs) > 0 {
			top = seqs[len(seqs)-1]
		}
		if top > 0 {
			raw, err := cs.GetFlushLink(ctx, org, volumeID, mountID, gen, top)
			if err != nil {
				return nil, err
			}
			var l FlushLink
			if err := json.Unmarshal(raw, &l); err != nil {
				return nil, fmt.Errorf("flush link %d: %w", top, err)
			}
			if l.Kind == linkSeal {
				return lastFlushBelow(ctx, cs, org, volumeID, mountID, gen, top)
			}
		}
		seal, _ := json.Marshal(FlushLink{V: 1, Kind: linkSeal, Seq: top + 1, By: by})
		err = cs.PutFlushLink(ctx, org, volumeID, mountID, gen, top+1, seal)
		if errors.Is(err, volimg.ErrFlushLinkExists) {
			continue // the old host flushed once more meanwhile: look again
		}
		if err != nil {
			return nil, err
		}
		return lastFlushBelow(ctx, cs, org, volumeID, mountID, gen, top+1)
	}
	return nil, fmt.Errorf("seal flush chain of %s g%d: the writer kept flushing", mountID, gen)
}

// lastFlushBelow is the newest flush link below seq (nil when none).
func lastFlushBelow(ctx context.Context, cs volimg.FlushChainStore, org, volumeID, mountID string, gen int, seq int64) (*FlushLink, error) {
	if seq <= 1 {
		return nil, nil
	}
	raw, err := cs.GetFlushLink(ctx, org, volumeID, mountID, gen, seq-1)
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
	last, err := SealFlushChain(ctx, cs, org, volumeID, mountID, gen, by)
	if err != nil || last == nil {
		return nil, err
	}
	mfs, err := LoadFlushManifests(last.Head, get)
	if err != nil {
		return nil, err
	}
	if n := len(mfs); n == 0 || int64(mfs[n-1].Seq) != last.Seq {
		return nil, fmt.Errorf("flush chain of %s g%d: head link %d names a manifest chain that ends elsewhere", mountID, gen, last.Seq)
	}
	return mfs, nil
}
