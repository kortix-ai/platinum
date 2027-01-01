package metad

// The store's identity. A metad pointed at the wrong store (a bad cluster
// file or DSN, a wiped database, a migration that copied nothing) used to
// serve it as if it were the right one: every volume read as empty, mounts
// reconnected onto a head older than the one they had applied, and new
// writes took inode numbers the real volume already uses.
//
// A store therefore carries a marker row, written once, with a random id:
//
//   - `sharedfs metad-init` writes it into a store that holds nothing (a new
//     deployment), and refuses one that holds anything;
//   - a store with volumes but no marker (every store from before the
//     marker) gets one the first time a metad opens it;
//   - metad refuses to start on a store with neither (Run, CheckStore).
//
// HelloOK.Store reports the id; a client sends back the id it was first
// given (Hello.Store) and metad refuses a hello naming another one. A hello
// whose FromStamp is above the volume's head (the store went back in time)
// is refused too (conn.go checkResume). A hello without either field (an
// older client) is not checked.
//
// The marker is a one-element tuple key, (prefix + "-store"), in the tuple
// key space a store copy (metad-kvcopy) carries over: a copied store keeps
// its identity, so clients of the source accept the target.

import (
	crand "crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"time"
)

func storeKey(prefix string) []byte { return pack(prefix + "-store") }

type storeMark struct {
	ID string `json:"id"`
	At int64  `json:"at"` // unix ns written
	By string `json:"by"` // "init" | "adopt"
}

// errBlankStore: the store holds no volume and no marker.
var errBlankStore = errors.New("the store holds no shared volumes and no store marker")

func readStoreMark(tx Tx, prefix string) (*storeMark, error) {
	b := must(tx.Get(storeKey(prefix)))
	if b == nil {
		return nil, nil
	}
	var m storeMark
	if err := json.Unmarshal(b, &m); err != nil || m.ID == "" {
		return nil, fmt.Errorf("store marker %q unreadable: %q", storeKey(prefix), b)
	}
	return &m, nil
}

// storeHasData: the store holds a volume of prefix (the volume-id registry
// counter, or any key under (prefix, ...): id-keyed and legacy name-keyed
// volumes).
func storeHasData(tx Tx, prefix string) bool {
	if must(tx.Get(vidCounterKey(prefix))) != nil {
		return true
	}
	b, e := prefixRange(pack(prefix))
	return len(mustRange(tx.GetRange(b, e, 1))) > 0
}

func newStoreID() string {
	var b [16]byte
	if _, err := crand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

// openStore returns the store's id, writing the marker when there is none:
// for a store with volumes always (adopt), for a blank one only with
// blankOK (else errBlankStore). by reports what this call did: "" (found
// a marker), "adopt" or "init". The volumes are looked for in a read of
// their own, so the marker's transaction touches its one key only (a
// Postgres group transaction holds one partition's lock).
func openStore(kv KV, prefix string, blankOK bool) (id, by string, err error) {
	type look struct {
		m    *storeMark
		data bool
	}
	r, err := kv.Read(func(tx Tx) (any, error) {
		m, err := readStoreMark(tx, prefix)
		if err != nil || m != nil {
			return look{m: m}, err
		}
		return look{data: storeHasData(tx, prefix)}, nil
	})
	if err != nil {
		return "", "", err
	}
	l := r.(look)
	if l.m != nil {
		return l.m.ID, "", nil
	}
	w := storeMark{ID: newStoreID(), At: time.Now().UnixNano(), By: "adopt"}
	if !l.data {
		if !blankOK {
			return "", "", errBlankStore
		}
		w.By = "init"
	}
	m, err := writeStoreMark(kv, prefix, w)
	if err != nil {
		return "", "", err
	}
	if m.ID != w.ID {
		return m.ID, "", nil // another metad marked it first
	}
	return m.ID, w.By, nil
}

// writeStoreMark writes w unless the store has a marker; it returns the
// marker the store holds after.
func writeStoreMark(kv KV, prefix string, w storeMark) (*storeMark, error) {
	r, _, _, err := kv.Update(func(tx Tx) (any, error) {
		if m, err := readStoreMark(tx, prefix); err != nil || m != nil {
			return m, err
		}
		b, _ := json.Marshal(w)
		tx.Set(storeKey(prefix), b)
		return &w, nil
	})
	if err != nil {
		return nil, err
	}
	return r.(*storeMark), nil
}

// CheckStore is metad's start-up check (Run): the store's id, marking a
// store that has volumes and no marker; a blank store is refused.
func CheckStore(kv KV, prefix string) (string, error) {
	id, by, err := openStore(kv, prefix, false)
	if errors.Is(err, errBlankStore) {
		return "", fmt.Errorf("refusing to serve prefix %q: %w: a wrong DSN or cluster file, a wiped store, a copy that did not run? (a new deployment initializes its store once with `sharedfs metad-init`)", prefix, err)
	}
	if err != nil {
		return "", fmt.Errorf("store marker: %w", err)
	}
	if by == "adopt" {
		log.Printf("metad store: prefix %q had volumes and no marker: marked it as store %s", prefix, id)
	}
	return id, nil
}

// InitStore marks a blank store as a new deployment's (metad-init). A store
// that holds anything is refused: it is not new.
func InitStore(kv KV, prefix string) (string, error) {
	id, by, err := openStore(kv, prefix, true)
	if err != nil {
		return "", err
	}
	if by != "init" {
		// marked before, or holding volumes (marked now, as metad would)
		return id, fmt.Errorf("prefix %q is not a new store: it is store %s", prefix, id)
	}
	return id, nil
}
