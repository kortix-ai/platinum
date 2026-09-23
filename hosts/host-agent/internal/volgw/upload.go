package volgw

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"sort"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Upload protocol limits (contract 4.3).
const (
	MaxPlanFiles  = 10000
	MaxPlanBlocks = 1000000
	uploadTTL     = time.Hour
)

// UploadFile is one file of an upload plan.
type UploadFile struct {
	Path   string   `json:"path"`
	Size   int64    `json:"size"`
	Mode   uint32   `json:"mode"`
	Mtime  int64    `json:"mtime"` // unix ms
	Blocks []string `json:"blocks"`
}

// PlanReq is POST uploads.
type PlanReq struct {
	Org       string           `json:"org"`
	Volume    string           `json:"volume"`
	Base      volimg.CommitRef `json:"base"`
	CommitID  string           `json:"commitId"` // the commit the upload becomes; minted by the CP at plan time
	Overwrite bool             `json:"overwrite"`
	Files     []UploadFile     `json:"files"`
	Dirs      []string         `json:"dirs"`
}

// PlanResp answers a plan.
type PlanResp struct {
	UploadID  string    `json:"uploadId"`
	Missing   []string  `json:"missing"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type uploadState struct {
	id, org, vol string
	commitID     string
	base         volimg.CommitRef
	overwrite    bool
	files        []UploadFile // clean paths
	dirs         []string
	lens         map[string]int // sha -> chunk length
	mu           sync.Mutex
	missing      map[string]bool
	expires      time.Time
}

type uploadTable struct {
	mu sync.Mutex
	m  map[string]*uploadState
}

func newUploadTable(string) *uploadTable { return &uploadTable{m: map[string]*uploadState{}} }

func (t *uploadTable) get(id, org, vol string) (*uploadState, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	for k, u := range t.m {
		if now.After(u.expires) {
			delete(t.m, k)
		}
	}
	u, ok := t.m[id]
	if !ok || u.org != org || u.vol != vol {
		return nil, apiErr(404, "not_found", "upload not found or expired", nil)
	}
	return u, nil
}

var zeroShaCache sync.Map // length -> sha of that many zero bytes

func zeroSha(n int) string {
	if v, ok := zeroShaCache.Load(n); ok {
		return v.(string)
	}
	h := sha256.Sum256(make([]byte, n))
	s := hex.EncodeToString(h[:])
	zeroShaCache.Store(n, s)
	return s
}

// UploadPlan validates a plan and returns the chunks the org store lacks.
func (g *Gateway) UploadPlan(ctx context.Context, r PlanReq) (*PlanResp, error) {
	if len(r.Files) > MaxPlanFiles {
		return nil, badRequest("at most 10000 files per upload")
	}
	if r.CommitID == "" {
		r.CommitID = volimg.NewID("vc")
	}
	st := &uploadState{id: volimg.NewID("vu"), org: r.Org, vol: r.Volume, commitID: r.CommitID, base: r.Base, overwrite: r.Overwrite,
		lens: map[string]int{}, missing: map[string]bool{}, expires: time.Now().Add(uploadTTL)}
	seen := map[string]bool{}
	blocks := 0
	for _, f := range r.Files {
		p, err := volimg.CleanPath(f.Path)
		if err != nil || p == "" {
			return nil, badRequest("bad file path " + f.Path)
		}
		if seen[p] {
			return nil, badRequest("duplicate path " + f.Path)
		}
		seen[p] = true
		if f.Size < 0 {
			return nil, badRequest("negative size")
		}
		want := int((f.Size + volimg.BlockSize - 1) / volimg.BlockSize)
		if len(f.Blocks) != want {
			return nil, badRequest("blocks must list one sha per 1 MiB chunk of " + f.Path)
		}
		blocks += want
		if blocks > MaxPlanBlocks {
			return nil, badRequest("at most 1000000 blocks per upload")
		}
		for k, b := range f.Blocks {
			if _, err := volimg.ParseSHA(b); err != nil {
				return nil, badRequest("bad block sha " + b)
			}
			n := int(min(volimg.BlockSize, f.Size-int64(k)*volimg.BlockSize))
			if old, ok := st.lens[b]; ok && old != n {
				return nil, badRequest("block " + b + " listed with two lengths")
			}
			st.lens[b] = n
		}
		if f.Mode == 0 {
			f.Mode = 0o644
		}
		f.Path = p
		st.files = append(st.files, f)
	}
	for _, d := range r.Dirs {
		p, err := volimg.CleanPath(d)
		if err != nil {
			return nil, badRequest("bad dir path " + d)
		}
		st.dirs = append(st.dirs, p)
	}
	if !r.Overwrite && len(st.files) > 0 {
		idx, err := g.index(ctx, r.Org, r.Volume, r.Base)
		if err != nil {
			return nil, err
		}
		var exists []string
		for _, f := range st.files {
			if _, ok, err := idx.Lookup(ctx, f.Path); err != nil {
				return nil, err
			} else if ok {
				exists = append(exists, "/"+f.Path)
				if len(exists) == 1000 {
					break
				}
			}
		}
		if len(exists) > 0 {
			return nil, apiErr(409, "path_exists", "paths exist", map[string]any{"paths": exists})
		}
	}
	// Which chunks does the org store lack? All-zero chunks are holes.
	var shas []string
	for s, n := range st.lens {
		if s != zeroSha(n) {
			shas = append(shas, s)
		}
	}
	sort.Strings(shas)
	var mu sync.Mutex
	errs := make(chan error, len(shas))
	sem := make(chan struct{}, 64)
	for _, s := range shas {
		sem <- struct{}{}
		go func() {
			defer func() { <-sem }()
			ok, err := g.cfg.Store.Has(ctx, r.Org, s)
			if err == nil && !ok {
				mu.Lock()
				st.missing[s] = true
				mu.Unlock()
			}
			errs <- err
		}()
	}
	for range shas {
		if err := <-errs; err != nil {
			return nil, err
		}
	}
	resp := &PlanResp{UploadID: st.id, Missing: []string{}, ExpiresAt: st.expires}
	for s := range st.missing {
		resp.Missing = append(resp.Missing, s)
	}
	sort.Strings(resp.Missing)
	g.uploads.mu.Lock()
	g.uploads.m[st.id] = st
	g.uploads.mu.Unlock()
	return resp, nil
}

// UploadBlock stores one chunk after hashing it: a client never names a key.
func (g *Gateway) UploadBlock(ctx context.Context, org, vol, id, sha string, body io.Reader) error {
	st, err := g.uploads.get(id, org, vol)
	if err != nil {
		return err
	}
	n, ok := st.lens[sha]
	if !ok {
		return badRequest("block is not part of this upload")
	}
	data, err := io.ReadAll(io.LimitReader(body, volimg.BlockSize+1))
	if err != nil {
		return err
	}
	if len(data) != n {
		return badRequest("block length does not match the plan")
	}
	h := sha256.Sum256(data)
	if hex.EncodeToString(h[:]) != sha {
		return badRequest("hash mismatch")
	}
	st.mu.Lock()
	missing := st.missing[sha]
	st.mu.Unlock()
	// The plan already HEADed every chunk: one it found missing goes
	// straight to a PUT.
	fp, fresh := g.cfg.Store.(interface {
		PutFresh(ctx context.Context, org string, raw []byte) (string, bool, error)
	})
	if missing && fresh {
		_, _, err = fp.PutFresh(ctx, org, data)
	} else {
		_, _, err = g.cfg.Store.Put(ctx, org, data)
	}
	if err != nil {
		return err
	}
	st.mu.Lock()
	delete(st.missing, sha)
	st.mu.Unlock()
	return nil
}

// UploadCommitReq is POST uploads/<id>/commit.
type UploadCommitReq struct {
	Org      string            `json:"org"`
	Volume   string            `json:"volume"`
	CommitID string            `json:"commitId"`       // default: the plan's
	Base     *volimg.CommitRef `json:"base,omitempty"` // default: the plan's base
}

// UploadCommitResult adds the file count.
type UploadCommitResult struct {
	CommitOut
	Files int `json:"files"`
}

// UploadCommit applies a completed plan as one commit.
func (g *Gateway) UploadCommit(ctx context.Context, id string, r UploadCommitReq) (*UploadCommitResult, error) {
	st, err := g.uploads.get(id, r.Org, r.Volume)
	if err != nil {
		return nil, err
	}
	st.mu.Lock()
	var still []string
	for s := range st.missing {
		still = append(still, s)
	}
	st.mu.Unlock()
	var missing []string
	for _, s := range still {
		ok, err := g.cfg.Store.Has(ctx, r.Org, s)
		if err != nil {
			return nil, err
		}
		if !ok {
			missing = append(missing, s)
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		if len(missing) > 1000 {
			missing = missing[:1000]
		}
		return nil, apiErr(400, "bad_request", "upload incomplete", map[string]any{"missing": missing})
	}
	base := st.base
	if r.Base != nil {
		base = *r.Base
	}
	if r.CommitID == "" {
		r.CommitID = st.commitID
	}
	unlock := g.lock(r.Volume)
	defer unlock()
	s, err := g.open(ctx, r.Org, r.Volume, base, r.CommitID)
	if err != nil {
		return nil, err
	}
	defer s.abort()
	for _, d := range st.dirs {
		if err := s.mkdirs(d); err != nil {
			return nil, err
		}
	}
	files := append([]UploadFile(nil), st.files...)
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	// Tails and other short chunks are fetched ahead in parallel, a batch at
	// a time: 10k small files must not cost 10k serial GETs.
	const batch = 256
	for start := 0; start < len(files); start += batch {
		part := files[start:min(start+batch, len(files))]
		cache, err := g.prefetchTails(ctx, r.Org, part)
		if err != nil {
			return nil, err
		}
		for _, f := range part {
			if err := s.mkdirs(volimg.ParentOf(f.Path)); err != nil {
				return nil, err
			}
			if err := s.clear(f.Path, st.overwrite, false); err != nil {
				return nil, err
			}
			chunks := make([]volimg.SHA, len(f.Blocks))
			for k, b := range f.Blocks {
				if b != zeroSha(st.lens[b]) {
					chunks[k], _ = volimg.ParseSHA(b)
				}
			}
			a := s.attrs(f.Mode & 0o7777)
			if f.Mtime > 0 {
				a.MtimeNs = f.Mtime * 1_000_000
				a.AtimeNs = a.MtimeNs
			}
			src := &volimg.ChunkedFile{Ctx: ctx, St: cachedStore{g.cfg.Store, cache}, Org: r.Org, Len: f.Size, Chunks: chunks}
			if _, err := volimg.WriteFile(s.fs, s.img, f.Path, a, src, &s.ws); err != nil {
				return nil, fsErr(err, f.Path)
			}
			s.touch(f.Path, s.vid())
			s.parents[volimg.ParentOf(f.Path)] = true
		}
	}
	out, err := s.finish(volimg.CommitDir(r.Org, r.Volume, r.CommitID), false)
	if err != nil {
		return nil, fsErr(err, "")
	}
	g.uploads.mu.Lock()
	delete(g.uploads.m, id)
	g.uploads.mu.Unlock()
	return &UploadCommitResult{CommitOut: out, Files: len(files)}, nil
}

func (g *Gateway) prefetchTails(ctx context.Context, org string, files []UploadFile) (map[string][]byte, error) {
	var want []string
	for _, f := range files {
		if n := len(f.Blocks); n > 0 && f.Size%volimg.BlockSize != 0 {
			tail := f.Blocks[n-1]
			if tail != zeroSha(int(f.Size%volimg.BlockSize)) {
				want = append(want, tail)
			}
		}
	}
	out := make(map[string][]byte, len(want))
	var mu sync.Mutex
	errs := make(chan error, len(want))
	sem := make(chan struct{}, 64)
	for _, s := range want {
		sem <- struct{}{}
		go func() {
			defer func() { <-sem }()
			b, err := g.cfg.Store.Get(ctx, org, s)
			if err == nil {
				mu.Lock()
				out[s] = b
				mu.Unlock()
			}
			errs <- err
		}()
	}
	for range want {
		if err := <-errs; err != nil {
			return nil, err
		}
	}
	return out, nil
}

// cachedStore serves prefetched chunks before the real store.
type cachedStore struct {
	volimg.BlockStore
	cache map[string][]byte
}

func (c cachedStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	if b, ok := c.cache[sha]; ok {
		return b, nil
	}
	return c.BlockStore.Get(ctx, org, sha)
}
