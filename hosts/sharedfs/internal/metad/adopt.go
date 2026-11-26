package metad

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// Adopt: a shared-volume file whose content is format 2 pieces already in
// the volume's org store (a block volume's file, converted to a shared
// volume). The file is cut into the shared volumes' 1 MiB chunks; each
// chunk's recipe is built from the pieces that cover it and stored under
// the chunk's name. No piece is stored again: the packs are claimed and
// named as they are.
//
// A chunk's name is the sha256 of its bytes, so each chunk is assembled
// once (its pieces read from the store) to learn it: the conversion reads
// the file, and writes only recipes. A chunk whose end no piece covers
// (zeros at the end of a file's last chunk) is stored as bytes instead,
// through the ordinary upload (its pieces dedupe against what is stored).

// AdoptSpan: bytes [Off, Off+Len) of the file are bytes [RefOff, RefOff+Len)
// of piece Refs[Ref]. Bytes no span covers are zero.
type AdoptSpan struct {
	Off    uint64 `json:"off"`
	Len    uint32 `json:"len"`
	Ref    int    `json:"ref"`
	RefOff uint32 `json:"ref_off"`
}

// AdoptRef is one piece (volfmt.ChunkRef), hex shas.
type AdoptRef struct {
	Sha      string `json:"sha"`
	Pack     string `json:"pack"`
	Off      uint64 `json:"off"`
	Stored   uint32 `json:"stored"`
	FrameRaw uint32 `json:"frame_raw"`
	At       uint32 `json:"at"`
	Raw      uint32 `json:"raw"`
}

// AdoptReq is what POST /vol/{vol}/adopt takes.
type AdoptReq struct {
	Size  int64       `json:"size"`
	Refs  []AdoptRef  `json:"refs"`
	Spans []AdoptSpan `json:"spans"`
}

// adoptMax bounds one adopted file (as a file is bounded elsewhere).
const adoptMax = 1 << 40

func (r AdoptRef) ref() (volfmt.ChunkRef, error) {
	c := volfmt.ChunkRef{Off: r.Off, Stored: r.Stored, FrameRaw: r.FrameRaw, At: r.At, Raw: r.Raw}
	var err error
	if c.Sha, err = volfmt.ParseSHA(r.Sha); err != nil {
		return c, err
	}
	if c.Pack, err = volfmt.ParseSHA(r.Pack); err != nil {
		return c, err
	}
	return c, c.Validate()
}

// Adopt stores the recipes of the chunks of a file made of existing pieces
// and returns the chunk names, in order (the file's chunk list).
func (s *ChunkStore) Adopt(req AdoptReq) ([]string, error) {
	if s.s3 == nil {
		return nil, errors.New("adopt needs the S3 tier")
	}
	if req.Size < 0 || req.Size > adoptMax {
		return nil, fmt.Errorf("size %d out of range", req.Size)
	}
	refs := make([]volfmt.ChunkRef, len(req.Refs))
	for i, r := range req.Refs {
		var err error
		if refs[i], err = r.ref(); err != nil {
			return nil, fmt.Errorf("ref %d: %w", i, err)
		}
	}
	cs := int64(wire2.ChunkSize)
	n := int((req.Size + cs - 1) / cs)
	per := make([][]AdoptSpan, n)
	var prev uint64
	for i, sp := range req.Spans {
		end := sp.Off + uint64(sp.Len)
		if sp.Len == 0 || sp.Ref < 0 || sp.Ref >= len(refs) || end > uint64(req.Size) || sp.Off < prev ||
			uint64(sp.RefOff)+uint64(sp.Len) > uint64(refs[sp.Ref].Raw) {
			return nil, fmt.Errorf("span %d out of range or out of order", i)
		}
		prev = end
		// cut at chunk boundaries
		for off := sp.Off; off < end; {
			k := int(off / uint64(cs))
			stop := min(end, uint64(k+1)*uint64(cs))
			per[k] = append(per[k], AdoptSpan{Off: off - uint64(k)*uint64(cs), Len: uint32(stop - off), Ref: sp.Ref, RefOff: sp.RefOff + uint32(off-sp.Off)})
			off = stop
		}
	}
	// every pack named must be safe to name now
	var pks []volfmt.SHA
	seen := map[volfmt.SHA]bool{}
	for _, r := range refs {
		if !seen[r.Pack] {
			seen[r.Pack] = true
			pks = append(pks, r.Pack)
		}
	}
	bad, err := s.claimPacks(pks)
	if err != nil {
		return nil, fmt.Errorf("claim packs: %w", err)
	}
	if len(bad) > 0 {
		return nil, fmt.Errorf("%d packs are gone from the store", len(bad))
	}
	names := make([]string, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)
	for k := 0; k < n; k++ {
		ln := int(min(cs, req.Size-int64(k)*cs))
		wg.Add(1)
		sem <- struct{}{}
		go func(k, ln int) {
			defer wg.Done()
			defer func() { <-sem }()
			names[k], errs[k] = s.adoptChunk(refs, per[k], ln)
		}(k, ln)
	}
	wg.Wait()
	for k, err := range errs {
		if err != nil {
			return nil, fmt.Errorf("chunk %d: %w", k, err)
		}
	}
	s.adopted.Add(int64(n))
	return names, nil
}

// adoptChunk stores one chunk's recipe (or, when its end is not covered,
// its bytes) and returns its name.
func (s *ChunkStore) adoptChunk(refs []volfmt.ChunkRef, spans []AdoptSpan, ln int) (string, error) {
	rec := &volfmt.Recipe{}
	idx := map[int]uint32{}
	for _, sp := range spans {
		ci, ok := idx[sp.Ref]
		if !ok {
			ci = uint32(len(rec.Chunks))
			idx[sp.Ref] = ci
			rec.Chunks = append(rec.Chunks, refs[sp.Ref])
		}
		rec.Spans = append(rec.Spans, volfmt.RecipeSpan{Off: uint32(sp.Off), Len: sp.Len, Chunk: ci, ChunkOff: sp.RefOff})
	}
	buf := make([]byte, volfmt.BlockSize)
	if len(rec.Spans) > 0 {
		if err := rec.Validate(); err != nil {
			return "", err
		}
		if err := rec.Assemble(context.Background(), buf, s.readPieces); err != nil {
			return "", err
		}
	}
	raw := buf[:ln]
	sha := shaHex(raw)
	if sha == zeroChunk {
		return sha, nil // never stored: every reader knows its bytes
	}
	if len(rec.Spans) == 0 || recipeLen(rec) != ln {
		// its end is zeros no piece covers: stored as bytes
		if err := s.putRaw(sha, raw); err != nil {
			return "", err
		}
		return sha, nil
	}
	if err := s.recipePut(mustSHA(sha), volfmt.EncodeRecipe(rec)); err != nil {
		return "", err
	}
	return sha, nil
}

// adoptHTTP: POST /vol/{vol}/adopt (this host only): the chunk names of a
// file made of pieces of the volume's org store (Adopt). The volume must
// have its org recorded.
func (s *Server) adoptHTTP(w http.ResponseWriter, r *http.Request) {
	vol := r.PathValue("vol")
	if !validVolName(vol) {
		http.Error(w, "bad volume name", 400)
		return
	}
	var req AdoptReq
	if err := json.NewDecoder(io.LimitReader(r.Body, 256<<20)).Decode(&req); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	v, _, err := s.volume(vol, false)
	if err != nil {
		http.Error(w, err.Error(), 404)
		return
	}
	org, err := v.org()
	if err != nil {
		http.Error(w, err.Error(), 503)
		return
	}
	if org == "" {
		http.Error(w, "the volume has no org recorded: its chunks are not in a block volumes' store", 409)
		return
	}
	cs, err := v.chunks()
	if err != nil {
		http.Error(w, err.Error(), 503)
		return
	}
	names, err := cs.Adopt(req)
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	writeJSON(w, map[string]any{"chunks": names})
}
