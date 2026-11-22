package metad

import (
	"encoding/json"
	"fmt"
	"log"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Staged rows of a land that died before its flip.
//
// A land that stages rows first writes a record ("lland", child) = landHdr
// in the parent, and every staging transaction marks the inodes it wrote
// ("lstage", child, ino) in the same transaction. The flip's last
// transaction clears both. A record whose land no longer holds the parent's
// root lease (holder metad-land, the record's generation, unexpired) is
// dead: its land's transactions all check that lease and abort, and the
// renewal never revives an expired lease. sweepLands removes a dead land's
// staged rows (live and history rows of the inode, its parent pointer and
// xattrs, its chunk rows and chunk version markers), then its marks and
// record. It runs at the start of every land into the volume (which then
// holds the root lease, so every other record is dead) and in GC.
//
// A record with Flipped set belongs to a split land (Atomic false) whose
// first flip transaction committed: some staged rows may be reachable, so
// its rows are kept; a re-run of that land (same child) completes it, and
// its record is dropped when that re-run starts. Any other such record is
// reported and kept.
//
// Staged chunk rows are ordinary chunk rows of the parent until then; the
// chunk store never deletes content by reference count (S3-confirmed chunks
// are only evicted from the local cache), so content stays readable.

type landHdr struct {
	Gens    [2]uint64 `json:"gens"`
	At      int64     `json:"at"`
	Flipped bool      `json:"flipped,omitempty"`
}

func (k *keys) lland(child string) []byte              { return cat(k.p, pack("lland", child)) }
func (k *keys) lstagePre(child string) []byte          { return cat(k.p, pack("lstage", child)) }
func (k *keys) lstage(child string, ino uint64) []byte { return cat(k.p, pack("lstage", child, ino)) }

// testLandAfterStage: tests only: runs between staging and flip; an error
// stops the land there (as if its metad died).
var testLandAfterStage func() error

// stagedRowTags: every row kind a staging transaction writes for an inode.
var stagedRowTags = []string{"i", "ih", "pa", "pah", "xa", "xah", "c", "cv"}

// sweepLands: see above. rerun: the child of the land about to run (its
// own Flipped record is dropped, rows kept). Returns inodes removed.
func sweepLands(kv KV, k *keys, rerun string) (int, error) {
	b, e := prefixRange(cat(k.p, pack("lland")))
	r, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, e, 0)), nil })
	if err != nil {
		return 0, err
	}
	pre := cat(k.p, pack("lland"))
	total := 0
	for _, hk := range r.([]KVPair) {
		child, _, err := decodeStr(hk.Key[len(pre):])
		if err != nil {
			continue
		}
		n, err := sweepLand(kv, k, child, rerun == child)
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

const (
	sweepDone = iota
	sweepMore
	sweepLive
	sweepKept
)

func sweepLand(kv KV, k *keys, child string, rerun bool) (int, error) {
	total := 0
	for {
		var n int
		r, _, _, err := kv.Update(func(tx Tx) (any, error) {
			n = 0
			raw := must(tx.Get(k.lland(child)))
			if raw == nil {
				return sweepDone, nil
			}
			var h landHdr
			json.Unmarshal(raw, &h)
			if l, _ := leaseGet(tx, k, wire2.RootIno, false).get(); l != nil && l.Cid == landHolder && l.Gen == h.Gens[0] && l.Exp > time.Now().UnixNano() {
				return sweepLive, nil
			}
			if h.Flipped && !rerun {
				return sweepKept, nil
			}
			b, e := prefixRange(k.lstagePre(child))
			marks := mustRange(tx.GetRange(b, e, 200))
			mp := k.lstagePre(child)
			for _, m := range marks {
				if !h.Flipped {
					ino, _, err := decodeInt(m.Key[len(mp):])
					if err != nil {
						continue
					}
					for _, t := range stagedRowTags {
						rk := cat(k.p, pack(t, ino))
						tx.Clear(rk) // the live row (prefixRange excludes the prefix itself)
						rb, re := prefixRange(rk)
						tx.ClearRange(rb, re)
					}
					n++
				}
				tx.Clear(m.Key)
			}
			if len(marks) < 200 {
				tx.Clear(k.lland(child))
				return sweepDone, nil
			}
			return sweepMore, nil
		})
		if err != nil {
			return total, fmt.Errorf("sweep land of %s: %w", child, err)
		}
		total += n
		switch r.(int) {
		case sweepKept:
			log.Printf("metad land of %s: record of a split land partly applied is kept (re-run that land to complete it)", child)
			return total, nil
		case sweepMore:
			continue
		default:
			if total > 0 {
				log.Printf("metad land of %s: removed %d staged inodes of a land that died before its flip", child, total)
			}
			return total, nil
		}
	}
}
