package metad

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/http"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Every filesystem writer reads this key in the same transaction as the
// mutation. This includes writers connected to other metads and clients
// authenticated before the cutover. A successful freeze conflicts with
// in-flight writes and survives a control plane restart. Never expire it
// by time: after a committed switch the old filesystem must stay sealed.
func (k *keys) conversion() []byte { return cat(k.p, pack("conversion")) }

func writable(f Future) error {
	if b := must(f); b != nil && (len(b) != 17 || b[0] != 0) {
		return fail(wire2.EROFS, "volume frozen for conversion")
	}
	return nil
}

type conversionFence struct {
	Token  string `json:"token"`
	Frozen bool   `json:"frozen"`
}

func readConversionFence(b []byte) conversionFence {
	if b == nil {
		return conversionFence{}
	}
	return conversionFence{Token: hex.EncodeToString(b), Frozen: len(b) != 17 || b[0] != 0}
}

var errFenceChanged = errors.New("conversion fence changed")
var errUploadBusy = errors.New("volume still has an unpublished upload or reserved name")
var errFenceBusy = errors.New("volume still has a live writer lease")

// Change the token even when the state does not change. A delayed release
// from an earlier control plane must never thaw a successor's freeze.
func (s *Server) conversionHTTP(w http.ResponseWriter, r *http.Request) {
	vol := r.PathValue("vol")
	if !validVolName(vol) {
		http.Error(w, "bad volume name", 400)
		return
	}
	var result any
	var err error
	if r.Method == http.MethodGet {
		result, err = s.kv.Read(func(tx Tx) (any, error) {
			k, e := volKeysTx(tx, s.cfg.Prefix, vol, false)
			if errors.Is(e, errNoVolume) {
				return conversionFence{}, nil
			}
			if e != nil {
				return nil, e
			}
			return readConversionFence(must(tx.Get(k.conversion()))), nil
		})
	} else {
		q := r.URL.Query()
		state := q.Get("state")
		if state != "open" && state != "frozen" {
			http.Error(w, "expected open or frozen", 400)
			return
		}
		v, _, e := s.volume(vol, true)
		if e != nil {
			http.Error(w, e.Error(), 503)
			return
		}
		result, err = v.changeFence(q.Get("expected"), state == "frozen")
	}
	switch {
	case errors.Is(err, errUploadBusy), errors.Is(err, errFenceChanged), errors.Is(err, errFenceBusy):
		http.Error(w, err.Error(), 409)
	case err != nil:
		http.Error(w, err.Error(), 503)
	default:
		writeJSON(w, result)
	}
}

func (v *Volume) changeFence(expected string, frozen bool) (any, error) {
	next := make([]byte, 17)
	rand.Read(next[1:])
	if frozen {
		next[0] = 1
	}
	result, _, _, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		k := v.k
		current := readConversionFence(must(tx.Get(k.conversion())))
		after := readConversionFence(next)
		if current == after { // retry after unknown commit
			return after, nil
		}
		if current.Token != expected {
			return nil, errFenceChanged
		}
		if after.Frozen {
			// Temporary names are indexed atomically with their directory
			// entries across all file API replicas. A freeze must not strand
			// a PUT between creation and rename. Never delete such names:
			// mounts can also create them. The final walk checks older data.
			lo, hi := prefixRange(cat(k.p, pack("conversion-upload")))
			if len(mustRange(tx.GetRange(lo, hi, 1))) != 0 {
				return nil, errUploadBusy
			}

			// A client with a delegation may have acknowledged local writes it
			// has yet to flush. Don't trap those behind the fence.
			now := time.Now().UnixNano()
			c := &txc{v: v, k: k, tx: tx, now: now, req: &wire2.Req{}}
			prefix := cat(k.p, pack("lease"))
			begin, end := prefixRange(prefix)
			for _, row := range mustRange(tx.GetRange(begin, end, 0)) {
				dir, _, err := decodeInt(row.Key[len(prefix):])
				if err != nil {
					return nil, err
				}
				l := decLease(row.Value)
				if l == nil || l.Exp > now || leInt(must(tx.Get(k.lexp(dir)))) > now {
					return nil, errFenceBusy
				}
				// Break expired identities so sticky renewals cannot reclaim
				// a delegation and acknowledge writes while frozen.
				c.breakStale(dir, l)
			}
			// In PostgreSQL SSI this reciprocal read prevents serialization of an
			// overlapping writer before the freeze but commitment after it.
			must(tx.Get(k.head()))
		}
		tx.Set(k.conversion(), next)
		return after, nil
	})
	return result, err
}
