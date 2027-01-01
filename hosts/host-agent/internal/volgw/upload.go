package volgw

import (
	"bytes"
	"compress/flate"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"sort"
	"sync"
	"syscall"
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
	ModeSet bool     `json:"modeSet,omitempty"`
	Path    string   `json:"path"`
	Size    int64    `json:"size"`
	Mode    uint32   `json:"mode"`
	Mtime   int64    `json:"mtime"` // unix ms
	Blocks  []string `json:"blocks"`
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
	// Removes are paths the commit removes before it writes Dirs and Files:
	// remove "a" and write "b" is a rename. A folder goes with its contents.
	// A path missing at the commit's base refuses the whole commit.
	Removes []string `json:"removes"`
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
	// Removes is how many paths of the plan's removes this gateway took. A
	// gateway that predates removes decodes a plan without them and answers
	// without this field, so a caller that sent removes and reads no count
	// knows they would be dropped and cancels the plan.
	Removes int `json:"removes"`
	// RemovedBytes is a floor of what the removes free at the plan's base, in
	// the unit of the volume's used bytes (see freedBytes), counted only for
	// a plan without overwrite (whose size the caller checks against the
	// volume's). 0 when not counted.
	RemovedBytes int64 `json:"removedBytes"`
	// RemovedBytesPartial says a bound stopped the count before the last of
	// the removes (maxRemovedRows, maxRemovedExtents): they free at least
	// RemovedBytes.
	RemovedBytesPartial bool `json:"removedBytesPartial,omitempty"`
}

// maxRemovedRows bounds the index rows a plan reads to count RemovedBytes,
// and maxRemovedExtents the extents it holds (24 bytes each) to find blocks
// two removed files map. Past either the count stops (RemovedBytesPartial).
// It is still a floor, so a size check built on it may refuse a plan that
// would fit, and never admits one that the same check would refuse with the
// exact count.
const (
	maxRemovedRows    = 100_000
	maxRemovedExtents = 1 << 18
)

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
	removes      []string // every remove the plan names, clean and sorted
	removeRoots  []string // removes not inside another remove: what the commit removes
	nblocks      int
	lens         map[volimg.SHA]int32 // sha -> chunk length
	mu           sync.Mutex
	missing      map[volimg.SHA]bool
	staged       int64              // bytes of missing chunks this plan has stored so far
	storing      map[volimg.SHA]int // missing chunks being stored right now, by writer count
	// ended: cancelled, refused for good or committed. No chunk starts to be
	// stored for it after that, and it cannot commit.
	ended bool
	// committed: it ended because a commit call built its commit.
	committed bool
	expires   time.Time
	deadline  time.Time // expires never passes it
	used      time.Time // last use, for fair eviction
}

type uploadTable struct {
	mu     sync.Mutex
	m      map[string]*uploadState
	blocks int // chunks named by live plans
	// done: plans a commit call built, kept for uploadTTL after their slot
	// is freed (at most maxDoneUploads of them, the oldest dropped first),
	// so a second commit call that looks one up after the first built it
	// hears "committed", not a bare not found. doneQ holds them oldest
	// first: forgetting expired ones pops its front and never scans.
	done  map[string]doneUpload
	doneQ []string
}

type doneUpload struct {
	org, vol string
	at       time.Time
}

// maxDoneUploads bounds the marks of built plans a gateway keeps. Past it a
// late second commit call of the oldest one hears a bare not found, which
// its control plane also handles (the intent it reads says committed).
const maxDoneUploads = 4096

func newUploadTable(string) *uploadTable {
	return &uploadTable{m: map[string]*uploadState{}, done: map[string]doneUpload{}}
}

// sweepLocked forgets expired plans and expired marks of committed ones.
func (t *uploadTable) sweepLocked(now time.Time) {
	for k, u := range t.m {
		if now.After(u.expires) {
			delete(t.m, k)
			t.blocks -= u.nblocks
		}
	}
	for len(t.doneQ) > 0 && now.Sub(t.done[t.doneQ[0]].at) > uploadTTL {
		t.dropOldestDoneLocked()
	}
}

func (t *uploadTable) dropOldestDoneLocked() {
	delete(t.done, t.doneQ[0])
	t.doneQ[0] = ""
	t.doneQ = t.doneQ[1:]
}

// committed frees a built plan's slot and remembers that it was built.
func (t *uploadTable) committed(st *uploadState) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if u, ok := t.m[st.id]; ok && u == st {
		delete(t.m, st.id)
		t.blocks -= u.nblocks
	}
	if _, ok := t.done[st.id]; ok {
		return
	}
	for len(t.doneQ) >= maxDoneUploads {
		t.dropOldestDoneLocked()
	}
	t.done[st.id] = doneUpload{st.org, st.vol, time.Now()}
	t.doneQ = append(t.doneQ, st.id)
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
		return t.orgFullLocked(st.org, now)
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

// orgFullLocked is the refusal for an org holding every one of its upload
// slots on this gateway. A slot frees when its upload commits, is cancelled,
// fails for good, or lapses unused; the refusal names the org's plans and
// when the next one lapses, and asks the client to look again shortly
// (another upload may finish at any time) rather than promising a slot.
func (t *uploadTable) orgFullLocked(org string, now time.Time) *Error {
	type held struct {
		ID        string    `json:"uploadId"`
		Volume    string    `json:"volume"`
		ExpiresAt time.Time `json:"expiresAt"`
	}
	var mine []held
	for _, u := range t.m {
		if u.org == org {
			mine = append(mine, held{u.id, u.vol, u.expires})
		}
	}
	sort.Slice(mine, func(i, j int) bool { return mine[i].ExpiresAt.Before(mine[j].ExpiresAt) })
	lapse := 0
	if len(mine) > 0 {
		lapse = int(max(0, mine[0].ExpiresAt.Sub(now).Seconds()+1))
	}
	return apiErr(429, "rate_limited",
		fmt.Sprintf("at most %d uploads in progress per organization; the next one lapses in %d s unless it is used. Commit or cancel an upload you no longer need, or retry shortly",
			maxUploadsPerOrg, lapse),
		map[string]any{"retryable": true, "reason": "org_uploads", "retryAfterSeconds": min(max(lapse, 1), 15),
			"nextLapseSeconds": lapse, "uploads": mine})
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

// take removes and returns the org's plan id, or not_found.
func (t *uploadTable) take(id, org, vol string) (*uploadState, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweepLocked(time.Now())
	u, ok := t.m[id]
	if !ok || u.org != org || u.vol != vol {
		return nil, apiErr(404, "not_found", "upload not found or expired", nil)
	}
	delete(t.m, id)
	t.blocks -= u.nblocks
	return u, nil
}

func (t *uploadTable) get(id, org, vol string) (*uploadState, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	t.sweepLocked(now)
	u, ok := t.m[id]
	if !ok || u.org != org || u.vol != vol {
		if d, built := t.done[id]; built && d.org == org && d.vol == vol {
			return nil, errUploadCommitted()
		}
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
	if len(r.Removes) > MaxPlanFiles {
		return nil, badRequest("at most 10000 removes per upload")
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
		if mode == 0 && !f.ModeSet {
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
		seen[p] = true
	}
	removes, roots, err := planRemoves(r.Removes, seen)
	if err != nil {
		return nil, err
	}
	st.removes, st.removeRoots = removes, roots
	var removedBytes int64
	var removedPartial bool
	if !r.Overwrite && (len(st.files) > 0 || len(roots) > 0) {
		idx, err := g.index(ctx, r.Org, r.Volume, r.Base)
		if err != nil {
			return nil, err
		}
		if removedBytes, removedPartial, err = freedBytes(ctx, idx, roots); err != nil {
			return nil, err
		}
		var exists []string
		for _, f := range st.files {
			if underAny(f.path, st.removeRoots) {
				continue // the commit removes what is there first
			}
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
	resp := &PlanResp{UploadID: st.id, Missing: make([]string, 0, len(st.missing)), ExpiresAt: st.expires, Codecs: []string{BlockCodecDeflateRaw},
		Removes: len(r.Removes), RemovedBytes: removedBytes, RemovedBytesPartial: removedPartial}
	for s := range st.missing {
		resp.Missing = append(resp.Missing, s.String())
	}
	sort.Strings(resp.Missing)
	if err := g.uploads.add(st); err != nil {
		return nil, err
	}
	return resp, nil
}

// planRemoves validates a plan's removes: each a clean path below the root,
// named once, and not a file or folder the same plan writes (seen). It
// returns all of them sorted (the commit checks each exists at the base),
// and the roots: those not inside another named remove, which the commit
// removes (removing a folder removes its contents). A path is a root when
// none of its ancestors is named, whatever names sort between them ("cfg",
// "cfg.bak", "cfg/x").
func planRemoves(in []string, seen map[string]bool) (all, roots []string, err error) {
	out := make([]string, 0, len(in))
	named := map[string]bool{}
	for _, r := range in {
		p, err := volimg.CleanPath(r)
		if err != nil || p == "" {
			return nil, nil, badRequest("bad remove path " + r)
		}
		if named[p] {
			return nil, nil, badRequest("duplicate remove path " + r)
		}
		if seen[p] {
			return nil, nil, badRequest("path " + r + " is both removed and written by this upload")
		}
		named[p] = true
		out = append(out, p)
	}
	sort.Strings(out)
	for _, p := range out {
		root := true
		for a := volimg.ParentOf(p); a != ""; a = volimg.ParentOf(a) {
			if named[a] {
				root = false
				break
			}
		}
		if root {
			roots = append(roots, p)
		}
	}
	return out, roots, nil
}

// freedBytes is a floor of what removing roots frees at idx, in the unit the
// control plane checks a plan's size in: the volume's used bytes, which count
// its filesystem's allocated blocks. pt-volfs frees an inode's blocks when
// its last link goes (every block its extents map, and its extent tree), so
// a regular file with one link frees at least the bytes its index extents
// map, in whole blocks. That is what it counts, at most the file's size:
//
//   - a hole maps no block, and neither does a file kept inside its inode: a
//     sparse file counts the blocks it holds, never its size;
//   - pt-volfs leaves an unwritten (fallocated) extent out of the index: its
//     blocks are freed and not counted;
//   - a file with another link counts nothing: a link outside the removes
//     keeps its blocks;
//   - a block is freed once, so no image byte counts twice: a file with an
//     extent over bytes that an extent sorted before it maps counts nothing.
//     Two paths of one inode (a link count a guest left wrong) and blocks two
//     inodes claim (an image written around its filesystem) are those cases.
//
// Two files with the same bytes share them only in the store (a block is
// named by its sha): in the filesystem each holds its own blocks and frees
// them. An image written around its filesystem (an extent over blocks its
// bitmap holds free) is outside this floor: the commit's allocation still
// refuses what does not fit. It reads at most maxRemovedRows index rows and
// holds at most maxRemovedExtents extents; partial says a bound stopped it.
func freedBytes(ctx context.Context, idx *volimg.Index, roots []string) (n int64, partial bool, err error) {
	var (
		counts []uint64   // per counted file: its mapped bytes, at most its size
		spans  []fileSpan // the image bytes the counted files' extents map
		rows   int
	)
	for _, p := range roots {
		err := idx.Walk(ctx, p, func(e *volimg.Entry) bool {
			rows++
			if e.Type == volimg.TypeFile && e.Nlink == 1 {
				if len(spans)+len(e.Extents) > maxRemovedExtents {
					partial = true
					return false
				}
				var mapped uint64
				for _, x := range e.Extents {
					end := x.ImageOff + x.Len
					if end < x.ImageOff {
						end = math.MaxUint64
					}
					spans = append(spans, fileSpan{off: x.ImageOff, end: end, file: len(counts)})
					mapped += x.Len
				}
				counts = append(counts, min(mapped, e.Size))
			}
			if rows >= maxRemovedRows {
				partial = true
				return false
			}
			return true
		})
		if err != nil {
			return 0, false, err
		}
		if partial {
			break
		}
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].off < spans[j].off })
	var reach uint64 // the end of the furthest span so far
	for _, s := range spans {
		if s.off < reach {
			counts[s.file] = 0
		}
		reach = max(reach, s.end)
	}
	for _, c := range counts {
		// Saturating: an inode a guest crafted never turns it negative.
		n += int64(min(c, uint64(math.MaxInt64-n)))
	}
	return n, partial, nil
}

// fileSpan is the image bytes [off, end) that one extent of counted file
// number file maps.
type fileSpan struct {
	off, end uint64
	file     int
}

// underAny reports whether p is one of dirs or inside one of them.
func underAny(p string, dirs []string) bool {
	for _, d := range dirs {
		if volimg.IsUnder(p, d) {
			return true
		}
	}
	return false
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
	// A body can take minutes to arrive: the plan may have ended meanwhile,
	// and what it reported staged then must stay true.
	st.mu.Lock()
	if st.ended {
		st.mu.Unlock()
		return errUploadEnded()
	}
	missing := st.missing[sha]
	if missing {
		if st.storing == nil {
			st.storing = map[volimg.SHA]int{}
		}
		st.storing[sha]++
	}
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
	st.mu.Lock()
	defer st.mu.Unlock()
	if missing {
		if st.storing[sha]--; st.storing[sha] <= 0 {
			delete(st.storing, sha)
		}
	}
	if err != nil {
		return err
	}
	if st.missing[sha] {
		st.staged += int64(n)
	}
	delete(st.missing, sha)
	return nil
}

func errUploadEnded() error {
	return apiErr(404, "not_found", "upload not found or expired: it was cancelled or has ended", nil)
}

// errUploadCommitted answers a commit call of an upload that another commit
// call has built: the same 404 as an ended upload, and "committed" says the
// commit exists, so the caller answers from it rather than plan again.
func errUploadCommitted() error {
	return apiErr(404, "not_found", "upload not found or expired: another commit call of it has committed it", map[string]any{"committed": true})
}

// end marks the plan ended and returns the bytes it may have left in the
// store: the missing chunks it stored, and those still being stored (a PUT
// already under way is not stopped, so it is counted as if it lands). Never
// less than what it really stores, since no chunk starts after this.
func (st *uploadState) end() int64 {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.ended = true
	n := st.staged
	for s := range st.storing {
		if st.missing[s] {
			n += int64(st.lens[s])
		}
	}
	return n
}

// UploadCancelResult answers DELETE uploads/<id>.
type UploadCancelResult struct {
	// Bytes of chunks the plan stored before it ended. They stay in the org
	// store until the sweep reclaims them (a chunk is shared by sha, so it is
	// never deleted here).
	StagedBytes int64 `json:"stagedBytes"`
}

// UploadCancel ends a plan without a commit and frees its slot.
func (g *Gateway) UploadCancel(id, org, vol string) (*UploadCancelResult, error) {
	st, err := g.uploads.take(id, org, vol)
	if err != nil {
		return nil, err
	}
	return &UploadCancelResult{StagedBytes: st.end()}, nil
}

// releaseOnRefusal ends a plan whose commit was refused for good: a path
// conflict or a bad block against the plan's own fixed base fails the same
// way on every retry, so the plan would only hold its slot until it lapsed.
// An incomplete upload (blocks still missing) and store or host errors stay
// retryable and keep the plan. The error says the plan is gone and what it
// staged, so the caller can release its reservation and plan again.
func (g *Gateway) releaseOnRefusal(id string, st *uploadState, err error) error {
	var ae *Error
	if err == nil || !errors.As(err, &ae) || ae.Status < 400 || ae.Status >= 500 || ae.Status == 429 {
		return err
	}
	if _, incomplete := ae.Extra["missing"]; incomplete {
		return err
	}
	st.mu.Lock()
	ended, committed := st.ended, st.committed
	st.mu.Unlock()
	// Cancelled or committed already: whoever ended it settled what it
	// staged. A committed plan is never released: its commit stands.
	if ended || committed {
		return err
	}
	g.uploads.remove(id)
	extra := map[string]any{"uploadReleased": true, "stagedBytes": st.end()}
	for k, v := range ae.Extra {
		extra[k] = v
	}
	return &Error{Status: ae.Status, Code: ae.Code, Msg: ae.Msg, Extra: extra}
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
	res, err := g.uploadCommit(ctx, id, st, r)
	return res, g.releaseOnRefusal(id, st, err)
}

func (st *uploadState) missingNow() []volimg.SHA {
	st.mu.Lock()
	defer st.mu.Unlock()
	out := make([]volimg.SHA, 0, len(st.missing))
	for s := range st.missing {
		out = append(out, s)
	}
	return out
}

func (g *Gateway) uploadCommit(ctx context.Context, id string, st *uploadState, r UploadCommitReq) (*UploadCommitResult, error) {
	st.mu.Lock()
	ended, committed := st.ended, st.committed
	st.mu.Unlock()
	if committed {
		return nil, errUploadCommitted()
	}
	if ended {
		return nil, errUploadEnded()
	}
	var missing []string
	for _, s := range st.missingNow() {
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
	unlock, err := g.lockCtx(ctx, r.Volume, "upload_commit", 0)
	if err != nil {
		return nil, err
	}
	defer unlock()
	// Again under the volume's lock: a second commit call of this upload that
	// passed the check above while the first was building waits for the lock
	// and finds the upload ended here. It never builds the commit a second
	// time (its files would replace the first build's under the same id).
	st.mu.Lock()
	ended, committed = st.ended, st.committed
	st.mu.Unlock()
	if committed {
		return nil, errUploadCommitted()
	}
	if ended {
		return nil, errUploadEnded()
	}
	s, err := g.open(ctx, r.Org, r.Volume, base, r.CommitID)
	if err != nil {
		return nil, err
	}
	defer s.abort()
	// Removes first, then folders, then files: remove "a" and write "b" is a
	// rename in one commit. Every remove must name a path the base holds, or
	// nothing is written.
	for _, p := range st.removes {
		if _, err := s.fs.Stat(p); err != nil {
			if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ENOTDIR) {
				return nil, apiErr(409, "path_not_found", "a path the upload removes does not exist at its base", map[string]any{"path": "/" + p})
			}
			return nil, fsErr(err, p)
		}
	}
	for _, p := range st.removeRoots {
		if err := s.remove(p, true); err != nil {
			return nil, err
		}
	}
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
	// Committed and ended in one locked section: a second call never sees
	// a committed plan that has not ended, so it is never released (see
	// releaseOnRefusal). What it staged is settled by the commit.
	st.mu.Lock()
	st.committed, st.ended = true, true
	st.mu.Unlock()
	g.uploads.committed(st)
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
