package metad

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// VerifyChunks proves a store's metadata can still be read in full: every
// chunk the volumes' retained history names (ReachAll's set) must be
// readable, not only named. A restored metadata store (infra/fdb/
// fdb-restore.sh) is as old as its backup, and the object sweep may have
// deleted chunks it names since; a count of inodes cannot see that.
//
// A chunk is readable when it is a small-file blob in the KV, or, in its
// volume's org store (else the base store an org store falls back to), its
// recipe and every pack the recipe names are in the bucket, or the base
// store holds it loose. Trash counts: the read path puts objects back from
// there. Every chunk is checked by HEAD (a recipe by GET); the first
// readSample chunks are also read whole and their bytes hashed.
//
// Read only: nothing is written to the KV or the bucket (the read path's
// restores from trash are not done here).
func VerifyChunks(kv KV, prefix string, legacy []string, base *S3, volRoot string, readSample int) (VerifyStats, error) {
	var st VerifyStats
	vols, err := Volumes(kv, prefix)
	if err != nil {
		return st, err
	}
	// getBlob only needs the KV and its prefix. Use the same org and legacy
	// lookup as a live read, without starting a server or its background jobs.
	lookup := &Server{kv: kv, cfg: Config{Prefix: prefix}}
	v := &chunkVerifier{lookup: lookup, base: base, volRoot: volRoot, sample: int64(readSample),
		views: map[string]*S3{}, packs: map[string]bool{}, seen: map[string]map[string]bool{}}
	for _, vol := range append(vols, legacy...) {
		org, err := volumeOrg(kv, prefix, vol)
		if err != nil {
			return st, fmt.Errorf("verify %s: org: %w", vol, err)
		}
		seen := v.seen[org]
		if seen == nil {
			seen = map[string]bool{}
			v.seen[org] = seen
		}
		var shas []string
		rs, err := Reach(kv, prefix, vol, seen, func(sha string) { shas = append(shas, sha) })
		if errors.Is(err, errNoVolume) {
			continue
		}
		if err != nil {
			return st, fmt.Errorf("verify %s: %w", vol, err)
		}
		st.Inodes += rs.Inodes
		if err := v.check(vol, org, shas); err != nil {
			return st, err
		}
	}
	st.Chunks, st.Blobs, st.Read, st.Missing = v.chunks.Load(), v.blobs.Load(), v.read.Load(), v.missing.Load()
	st.FirstMissing = v.first
	return st, nil
}

// VerifyStats is what VerifyChunks found.
type VerifyStats struct {
	Inodes, Chunks, Blobs, Read, Missing int64
	FirstMissing                         []string // up to 10, "<volume> <sha>: <why>"
}

type chunkVerifier struct {
	lookup  *Server
	base    *S3
	volRoot string
	sample  int64

	mu    sync.Mutex
	views map[string]*S3             // org -> its store's view of the bucket
	packs map[string]bool            // view prefix + pack -> present
	seen  map[string]map[string]bool // org -> chunks checked
	first []string

	chunks, blobs, read, missing atomic.Int64
}

// volumeOrg is the org a volume's chunks are stored under ("" = none
// recorded: the base store).
func volumeOrg(kv KV, prefix, vol string) (string, error) {
	r, err := kv.Read(func(tx Tx) (any, error) { return must(tx.Get(pack(prefix+"-vorg", vol))), nil })
	if err != nil {
		return "", err
	}
	b, _ := r.([]byte)
	return string(b), nil
}

// view is the bucket as org's store sees it (the base store for "" or
// without a vol root).
func (v *chunkVerifier) view(org string) *S3 {
	if org == "" || v.volRoot == "" {
		return v.base
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if c := v.views[org]; c != nil {
		return c
	}
	c := *v.base
	c.Prefix = v.volRoot + "/" + org + "/"
	v.views[org] = &c
	return &c
}

func (v *chunkVerifier) check(vol, org string, shas []string) error {
	sem := make(chan struct{}, 32)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var first error
	for _, sha := range shas {
		wg.Add(1)
		sem <- struct{}{}
		go func(sha string) {
			defer wg.Done()
			defer func() { <-sem }()
			v.chunks.Add(1)
			why, err := v.readable(org, sha)
			if err != nil {
				mu.Lock()
				if first == nil {
					first = fmt.Errorf("verify %s chunk %s: %w", vol, sha, err)
				}
				mu.Unlock()
				return
			}
			if why != "" {
				v.missing.Add(1)
				v.mu.Lock()
				if len(v.first) < 10 {
					v.first = append(v.first, fmt.Sprintf("%s %s: %s", vol, sha, why))
				}
				v.mu.Unlock()
			}
		}(sha)
	}
	wg.Wait()
	return first
}

// readable answers "" when chunk sha can be read, else why not. err: the
// check itself failed (the bucket or the KV did not answer).
func (v *chunkVerifier) readable(org, sha string) (string, error) {
	if sha == zeroChunk {
		return "", nil
	}
	if !validSha(sha) {
		return "not a chunk name", nil
	}
	b, err := v.lookup.getBlob(org, sha, true)
	if err == nil {
		if _, err := dedupe.Verify(sha, b); err != nil {
			return "blob does not hash to its name", nil
		}
		v.blobs.Add(1)
		return "", nil
	}
	if !errors.Is(err, ErrNotFound) {
		return "", err
	}
	stores := []*S3{v.view(org)}
	if b := v.base; stores[0] != b {
		stores = append(stores, b) // the base store an org store falls back to
	}
	why := "no recipe, loose object or blob"
	for _, s := range stores {
		w, err := v.inStore(s, sha, s == v.base)
		if err != nil || w == "" {
			return w, err
		}
		why = w
	}
	return why, nil
}

// inStore checks sha in one store: its recipe and the packs it names, else
// (loose: the base store) its loose object.
func (v *chunkVerifier) inStore(s *S3, sha string, loose bool) (string, error) {
	blob, err := getLiveOrTrash(s, kRecipes, sha, 4<<20)
	if err != nil {
		return "", err
	}
	if blob != nil {
		raw, err := volfmt.Decode(blob)
		if err != nil {
			return "recipe does not decode: " + err.Error(), nil
		}
		rec, err := volfmt.DecodeRecipe(raw)
		if err != nil {
			return "recipe does not decode: " + err.Error(), nil
		}
		for _, pk := range rec.Packs() {
			ok, err := v.packPresent(s, pk.String())
			if err != nil {
				return "", err
			}
			if !ok {
				return "pack " + pk.String() + " of its recipe is gone", nil
			}
		}
		if v.read.Add(1) <= v.sample {
			return readRecipe(s, sha, rec)
		}
		v.read.Add(-1)
		return "", nil
	}
	if !loose {
		return "no recipe", nil
	}
	for _, k := range []string{s.objKey(kLoose, sha), s.trashKey(kLoose, sha)} {
		if v.read.Add(1) <= v.sample {
			b, err := s.getObject(k, 64<<20)
			if errors.Is(err, ErrNotFound) {
				v.read.Add(-1)
				continue
			}
			if err != nil {
				return "", err
			}
			if !verifies(sha, b) {
				return "loose object does not hash to its name", nil
			}
			return "", nil
		}
		v.read.Add(-1)
		_, ok, err := s.head(k)
		if err != nil || ok {
			return "", err
		}
	}
	return "no recipe or loose object", nil
}

func (v *chunkVerifier) packPresent(s *S3, pk string) (bool, error) {
	key := s.Prefix + pk
	v.mu.Lock()
	ok, known := v.packs[key]
	v.mu.Unlock()
	if known {
		return ok, nil
	}
	ok = false
	for _, k := range []string{s.objKey(kPacks, pk), s.trashKey(kPacks, pk)} {
		_, found, err := s.head(k)
		if err != nil {
			return false, err
		}
		if found {
			ok = true
			break
		}
	}
	v.mu.Lock()
	v.packs[key] = ok
	v.mu.Unlock()
	return ok, nil
}

// getLiveOrTrash reads an object at its key, else in trash; nil when in
// neither.
func getLiveOrTrash(s *S3, kind, sha string, limit int64) ([]byte, error) {
	for _, k := range []string{s.objKey(kind, sha), s.trashKey(kind, sha)} {
		b, err := s.getObject(k, limit)
		if err == nil {
			return b, nil
		}
		if !errors.Is(err, ErrNotFound) {
			return nil, err
		}
	}
	return nil, nil
}

// readRecipe reads chunk sha whole through its recipe (each frame by a
// ranged GET, live or trash) and checks its bytes hash to its name.
func readRecipe(s *S3, sha string, rec *volfmt.Recipe) (string, error) {
	var fail error
	read := func(_ context.Context, refs []volfmt.ChunkRef) ([][]byte, error) {
		out := make([][]byte, len(refs))
		for i, r := range refs {
			var stored []byte
			var err error
			for _, k := range []string{s.objKey(kPacks, r.Pack.String()), s.trashKey(kPacks, r.Pack.String())} {
				if stored, err = s.getRange(k, int64(r.Off), int64(r.Stored)); !errors.Is(err, ErrNotFound) {
					break
				}
			}
			if err != nil {
				if !errors.Is(err, ErrNotFound) {
					fail = err
				}
				return nil, err
			}
			frame, err := volfmt.DecodeFrame(r, stored)
			if err != nil {
				return nil, err
			}
			if out[i], err = volfmt.ChunkOf(r, frame); err != nil {
				return nil, err
			}
		}
		return out, nil
	}
	buf := make([]byte, volfmt.BlockSize)
	if err := rec.Assemble(context.Background(), buf, read); err != nil {
		if fail != nil {
			return "", fail
		}
		return "does not assemble: " + err.Error(), nil
	}
	// a block writer's recipe of a whole block leaves its trailing zeros
	// out (assembleRaw)
	if n := recipeLen(rec); shaHex(buf[:n]) != sha && (n == len(buf) || shaHex(buf) != sha) {
		return "assembles to other bytes", nil
	}
	return "", nil
}
