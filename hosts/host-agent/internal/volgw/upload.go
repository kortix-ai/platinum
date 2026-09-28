package volgw

import (
	"bytes"
	"compress/flate"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"log"
	"sort"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Upload protocol limits (contract 4.3).
const (
	MaxPlanFiles  = 10000
	MaxPlanBlocks = 1000000
	// A plan stays alive this long after its last use (the plan itself, a
	// block, the commit): a stalled client gives its memory back promptly,
	// and a slow one that keeps sending blocks keeps it, up to
	// maxUploadLifetime from its plan however often it is touched.
	uploadTTL         = 15 * time.Minute
	maxUploadLifetime = 2 * time.Hour
	// Live plans are held in memory until their commit, so they are capped
	// per org and per gateway, and by the blocks they name in total. The
	// gateway caps are shared fairly: when one is full, a plan from an org
	// holding less takes the room of the least recently used plan of the org
	// holding the most, so a few orgs cannot keep every other one out. Past
	// the caps a new plan is refused with a retryable error.
	maxUploadsPerOrg  = 4
	maxUploadsTotal   = 64
	maxLiveBlocks     = MaxPlanBlocks
	maxPlanBody       = 32 << 20
	planHeadParallel  = 64
	tailFetchParallel = 64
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
	// Codecs are the block encodings UploadBlock accepts besides raw. A
	// client only compresses when its plan names the codec, so an older
	// gateway is never sent bytes it cannot read.
	Codecs []string `json:"codecs"`
}

// BlockCodecDeflateRaw is a block sent as a raw DEFLATE stream (RFC 1951,
// the browser's CompressionStream("deflate-raw")).
const BlockCodecDeflateRaw = "deflate-raw"

// planFile is one file of a live plan, compact: its chunk shas live in the
// plan's shared table.
type planFile struct {
	path   string
	size   int64
	mode   uint32
	mtime  int64
	blocks []volimg.SHA // a slice of uploadState.shas
}

type uploadState struct {
	id, org, vol string
	commitID     string
	base         volimg.CommitRef
	overwrite    bool
	files        []planFile // clean paths
	dirs         []string
	nblocks      int
	lens         map[volimg.SHA]int32 // sha -> chunk length
	mu           sync.Mutex
	missing      map[volimg.SHA]bool
	expires      time.Time
	deadline     time.Time // expires never passes it
	used         time.Time // last use, for fair eviction
}

type uploadTable struct {
	mu     sync.Mutex
	m      map[string]*uploadState
	blocks int // chunks named by live plans
}

func newUploadTable(string) *uploadTable { return &uploadTable{m: map[string]*uploadState{}} }

// sweepLocked forgets expired plans.
func (t *uploadTable) sweepLocked(now time.Time) {
	for k, u := range t.m {
		if now.After(u.expires) {
			delete(t.m, k)
			t.blocks -= u.nblocks
		}
	}
}

// add admits a plan under the caps.
func (t *uploadTable) add(st *uploadState) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	t.sweepLocked(now)
	perOrg := 0
	for _, u := range t.m {
		if u.org == st.org {
			perOrg++
		}
	}
	if perOrg >= maxUploadsPerOrg {
		return apiErr(429, "rate_limited", fmt.Sprintf("at most %d uploads in progress per organization; commit or let one expire first", maxUploadsPerOrg),
			map[string]any{"retryable": true, "reason": "org_uploads", "retryAfterSeconds": 30})
	}
	for len(t.m) >= maxUploadsTotal || t.blocks+st.nblocks > maxLiveBlocks {
		v := t.fairVictimLocked(st)
		if v == nil {
			return apiErr(503, "unavailable", "the volume gateway is at its limit of uploads in progress; retry shortly",
				map[string]any{"retryable": true, "reason": "gateway_busy", "retryAfterSeconds": 5})
		}
		delete(t.m, v.id)
		t.blocks -= v.nblocks
	}
	st.used = now
	if st.deadline.IsZero() {
		st.deadline = now.Add(maxUploadLifetime)
	}
	t.m[st.id] = st
	t.blocks += st.nblocks
	return nil
}

// fairVictimLocked picks the plan to give up for st when a gateway cap is
// full: the least recently used plan of the org holding the most (plans when
// the plan cap is full, blocks when the block cap is), and only while that
// org would still hold more than st's org once st is in. Nil when the room
// is held fairly already.
func (t *uploadTable) fairVictimLocked(st *uploadState) *uploadState {
	byBlocks := len(t.m) < maxUploadsTotal
	type share struct {
		plans, blocks int
		lru           *uploadState
	}
	orgs := map[string]*share{}
	for _, u := range t.m {
		s := orgs[u.org]
		if s == nil {
			s = &share{}
			orgs[u.org] = s
		}
		s.plans++
		s.blocks += u.nblocks
		if s.lru == nil || u.used.Before(s.lru.used) {
			s.lru = u
		}
	}
	mine := orgs[st.org]
	if mine == nil {
		mine = &share{}
	}
	weight := func(s *share) int {
		if byBlocks {
			return s.blocks
		}
		return s.plans
	}
	after := weight(mine) + 1
	if byBlocks {
		after = mine.blocks + st.nblocks
	}
	var top *share
	var topOrg string
	for org, s := range orgs {
		if org == st.org {
			continue
		}
		if top == nil || weight(s) > weight(top) || (weight(s) == weight(top) && s.lru.used.Before(top.lru.used)) {
			top, topOrg = s, org
		}
	}
	if top == nil || weight(top) <= after {
		return nil
	}
	log.Printf("[volgw] upload %s of org %s gives way to a plan of org %s (fair share of the gateway's uploads)", top.lru.id, topOrg, st.org)
	return top.lru
}

func (t *uploadTable) remove(id string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if u, ok := t.m[id]; ok {
		delete(t.m, id)
		t.blocks -= u.nblocks
	}
}

func (t *uploadTable) get(id, org, vol string) (*uploadState, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	t.sweepLocked(now)
	u, ok := t.m[id]
	if !ok || u.org != org || u.vol != vol {
		return nil, apiErr(404, "not_found", "upload not found or expired", nil)
	}
	u.expires = now.Add(uploadTTL)
	if !u.deadline.IsZero() && u.expires.After(u.deadline) {
		u.expires = u.deadline
	}
	u.used = now
	return u, nil
}

var zeroShaCache sync.Map // length -> sha of that many zero bytes

func zeroSha(n int) volimg.SHA {
	if v, ok := zeroShaCache.Load(n); ok {
		return v.(volimg.SHA)
	}
	s := volimg.SHA(sha256.Sum256(make([]byte, n)))
	zeroShaCache.Store(n, s)
	return s
}

// blockLener is a store that can tell a stored block's raw length.
type blockLener interface {
	BlockLen(ctx context.Context, org, sha string) (int64, bool, error)
}

// storedLen reports whether the org store holds sha, and its raw length.
func (g *Gateway) storedLen(ctx context.Context, org string, sha volimg.SHA) (int64, bool, error) {
	if bl, ok := g.cfg.Store.(blockLener); ok {
		return bl.BlockLen(ctx, org, sha.String())
	}
	ok, err := g.cfg.Store.Has(ctx, org, sha.String())
	if err != nil || !ok {
		return 0, ok, err
	}
	raw, err := g.cfg.Store.Get(ctx, org, sha.String())
	if err != nil {
		return 0, false, err
	}
	return int64(len(raw)), true, nil
}

// uploadMode keeps the permission and sticky bits of a mode the API sets.
// Files the gateway writes are owned by root, and a volume is mounted by
// other sandboxes: setuid and setgid are never granted through the API.
func uploadMode(m uint32) uint32 { return m & 0o1777 }

// UploadPlan validates a plan and returns the chunks the org store lacks.
func (g *Gateway) UploadPlan(ctx context.Context, r PlanReq) (*PlanResp, error) {
	if len(r.Files) > MaxPlanFiles {
		return nil, badRequest("at most 10000 files per upload")
	}
	if r.CommitID == "" {
		r.CommitID = volimg.NewID("vc")
	}
	st := &uploadState{id: volimg.NewID("vu"), org: r.Org, vol: r.Volume, commitID: r.CommitID, base: r.Base, overwrite: r.Overwrite,
		lens: map[volimg.SHA]int32{}, missing: map[volimg.SHA]bool{}, expires: time.Now().Add(uploadTTL)}
	seen := map[string]bool{}
	var total int64
	for _, f := range r.Files {
		if f.Size < 0 {
			return nil, badRequest("negative size")
		}
		total += (f.Size + volimg.FSBlockSize - 1) / volimg.FSBlockSize * volimg.FSBlockSize
		st.nblocks += len(f.Blocks)
	}
	if st.nblocks > MaxPlanBlocks {
		return nil, badRequest("at most 1000000 blocks per upload")
	}
	// Nothing larger than the volume can land in it: refuse it before any
	// of it is held in memory or HEADed.
	if r.Base.SizeBytes > 0 && total > r.Base.SizeBytes {
		return nil, apiErr(403, "quota_exceeded", "the upload is larger than the volume", map[string]any{"limit": "bytes", "max": r.Base.SizeBytes})
	}
	shas := make([]volimg.SHA, 0, st.nblocks)
	for _, f := range r.Files {
		p, err := volimg.CleanPath(f.Path)
		if err != nil || p == "" {
			return nil, badRequest("bad file path " + f.Path)
		}
		if seen[p] {
			return nil, badRequest("duplicate path " + f.Path)
		}
		seen[p] = true
		want := int((f.Size + volimg.BlockSize - 1) / volimg.BlockSize)
		if len(f.Blocks) != want {
			return nil, badRequest("blocks must list one sha per 1 MiB chunk of " + f.Path)
		}
		first := len(shas)
		for k, b := range f.Blocks {
			sha, err := volimg.ParseSHA(b)
			if err != nil {
				return nil, badRequest("bad block sha " + b)
			}
			n := int32(min(volimg.BlockSize, f.Size-int64(k)*volimg.BlockSize))
			if old, ok := st.lens[sha]; ok && old != n {
				return nil, badRequest("block " + b + " listed with two lengths")
			}
			st.lens[sha] = n
			shas = append(shas, sha)
		}
		mode := f.Mode
		if mode == 0 {
			mode = 0o644
		}
		st.files = append(st.files, planFile{path: p, size: f.Size, mode: uploadMode(mode), mtime: f.Mtime, blocks: shas[first:len(shas):len(shas)]})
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
			if _, ok, err := idx.Lookup(ctx, f.path); err != nil {
				return nil, err
			} else if ok {
				exists = append(exists, "/"+f.path)
				if len(exists) == 1000 {
					break
				}
			}
		}
		if len(exists) > 0 {
			return nil, apiErr(409, "path_exists", "paths exist", map[string]any{"paths": exists})
		}
	}
	// Which chunks does the org store lack? All-zero chunks are holes. A
	// chunk it holds must hold exactly the planned bytes: a sha names
	// content, and an upload tail stored under it is shorter than a block.
	var check []volimg.SHA
	for s, n := range st.lens {
		if s != zeroSha(int(n)) {
			check = append(check, s)
		}
	}
	sort.Slice(check, func(i, j int) bool { return bytes.Compare(check[i][:], check[j][:]) < 0 })
	var mu sync.Mutex
	var firstErr error
	var wg sync.WaitGroup
	sem := make(chan struct{}, planHeadParallel)
	for _, s := range check {
		sem <- struct{}{}
		wg.Add(1)
		go func() {
			defer func() { <-sem; wg.Done() }()
			var n int64
			var ok bool
			err := volimg.Safely(func() (err error) {
				n, ok, err = g.storedLen(ctx, r.Org, s)
				return err
			})
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err != nil:
				if firstErr == nil {
					firstErr = err
				}
			case !ok:
				st.missing[s] = true
			case n != int64(st.lens[s]):
				if firstErr == nil {
					firstErr = badRequest(fmt.Sprintf("block %s is stored with %d bytes; the plan lists it with %d", s, n, st.lens[s]))
				}
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	resp := &PlanResp{UploadID: st.id, Missing: make([]string, 0, len(st.missing)), ExpiresAt: st.expires, Codecs: []string{BlockCodecDeflateRaw}}
	for s := range st.missing {
		resp.Missing = append(resp.Missing, s.String())
	}
	sort.Strings(resp.Missing)
	if err := g.uploads.add(st); err != nil {
		return nil, err
	}
	return resp, nil
}

// UploadBlock stores one chunk after hashing it: a client never names a key.
func (g *Gateway) UploadBlock(ctx context.Context, org, vol, id, shaHex, codec string, body io.Reader) error {
	// Its own lane: a wide upload queues behind itself, not in front of every
	// other volume's commits and reads on this gateway.
	ctx = volimg.WithLane(ctx, "u/"+id)
	st, err := g.uploads.get(id, org, vol)
	if err != nil {
		return err
	}
	sha, err := volimg.ParseSHA(shaHex)
	if err != nil {
		return badRequest("bad block sha")
	}
	n, ok := st.lens[sha]
	if !ok {
		return badRequest("block is not part of this upload")
	}
	switch codec {
	case "":
	case BlockCodecDeflateRaw:
		// The inflated size is capped like a raw body, so a small stream that
		// expands without bound is cut at one block and fails the length check.
		fr := flate.NewReader(io.LimitReader(body, volimg.BlockSize+1))
		defer fr.Close()
		body = fr
	default:
		return badRequest("unknown block codec " + codec)
	}
	data, err := io.ReadAll(io.LimitReader(body, volimg.BlockSize+1))
	if err != nil {
		if codec != "" {
			return badRequest("block does not decode as " + codec)
		}
		return err
	}
	if len(data) != int(n) {
		return badRequest("block length does not match the plan")
	}
	if volimg.Sum(data) != sha {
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
	var still []volimg.SHA
	for s := range st.missing {
		still = append(still, s)
	}
	st.mu.Unlock()
	var missing []string
	for _, s := range still {
		ok, err := g.cfg.Store.Has(ctx, r.Org, s.String())
		if err != nil {
			return nil, err
		}
		if !ok {
			missing = append(missing, s.String())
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
	files := append([]planFile(nil), st.files...)
	sort.Slice(files, func(i, j int) bool { return files[i].path < files[j].path })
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
			if err := s.mkdirs(volimg.ParentOf(f.path)); err != nil {
				return nil, err
			}
			if err := s.clear(f.path, st.overwrite, false); err != nil {
				return nil, err
			}
			chunks := make([]volimg.SHA, len(f.blocks))
			for k, b := range f.blocks {
				if b != zeroSha(int(st.lens[b])) {
					chunks[k] = b
				}
			}
			a := s.attrs(f.mode)
			if f.mtime > 0 {
				a.MtimeNs = f.mtime * 1_000_000
				a.AtimeNs = a.MtimeNs
			}
			src := &volimg.ChunkedFile{Ctx: ctx, St: cachedStore{g.cfg.Store, cache}, Org: r.Org, Len: f.size, Chunks: chunks}
			if _, err := volimg.WriteFile(s.fs, s.img, f.path, a, src, &s.ws); err != nil {
				return nil, fsErr(err, f.path)
			}
			s.touch(f.path, s.vid())
			s.parents[volimg.ParentOf(f.path)] = true
		}
	}
	out, err := s.finish(volimg.CommitDir(r.Org, r.Volume, r.CommitID), false)
	if err != nil {
		return nil, fsErr(err, "")
	}
	g.uploads.remove(id)
	return &UploadCommitResult{CommitOut: out, Files: len(files)}, nil
}

func (g *Gateway) prefetchTails(ctx context.Context, org string, files []planFile) (map[string][]byte, error) {
	type tail struct {
		sha volimg.SHA
		n   int
	}
	var want []tail
	for _, f := range files {
		if n := len(f.blocks); n > 0 && f.size%volimg.BlockSize != 0 {
			t := tail{f.blocks[n-1], int(f.size % volimg.BlockSize)}
			if t.sha != zeroSha(t.n) {
				want = append(want, t)
			}
		}
	}
	out := make(map[string][]byte, len(want))
	var mu sync.Mutex
	errs := make(chan error, len(want))
	sem := make(chan struct{}, tailFetchParallel)
	for _, t := range want {
		sem <- struct{}{}
		go func() {
			defer func() { <-sem }()
			var b []byte
			err := volimg.Safely(func() (err error) {
				b, err = g.cfg.Store.Get(ctx, org, t.sha.String())
				return err
			})
			if err == nil && len(b) != t.n {
				err = badRequest(fmt.Sprintf("block %s is %d bytes; the plan lists it with %d", t.sha, len(b), t.n))
			}
			if err == nil {
				mu.Lock()
				out[t.sha.String()] = b
				mu.Unlock()
			}
			errs <- err
		}()
	}
	var first error
	for range want {
		if err := <-errs; err != nil && first == nil {
			first = err
		}
	}
	if first != nil {
		return nil, first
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
