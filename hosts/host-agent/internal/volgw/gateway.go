// Package volgw is the volume gateway: file access to a volume with no
// sandbox attached, and the per-volume merge actor. Reads come straight from
// a commit's index plus its image blocks; nothing is mounted. Mutations and
// merges open the head image lazily as a scratch overlay, change it through
// pt-volfs (userspace ext4 under seccomp), and publish a new image and index.
// The CP turns what they publish into a commit with the head CAS.
package volgw

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"sort"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Config configures a Gateway.
type Config struct {
	HostID     string
	Store      volimg.BlockStore
	Helper     string // pt-volfs; default volimg.DefaultHelper
	ScratchDir string // local scratch (mkfs, upload state)
	// ImageTool runs one e2fsprogs command that reads or writes image, and
	// returns its output and its own exit status (*exec.ExitError). The host
	// agent's runs it in the jail every image gets (cmd/host-agent
	// guestfs_jail.go). Nil refuses to build a root volume's seed.
	ImageTool      func(ctx context.Context, image string, argv ...string) ([]byte, error)
	Parallelism    int   // uploads in flight per commit; default 64
	ScratchLimit   int64 // copied-up bytes per mutation; default 2 GiB
	SubdirMaxBytes int64 // default 10 GiB
	CP             CPClient
	// Catalog is the control plane's chunk catalog for one volume's writes
	// (a conversion's); nil: chunks are deduplicated within the write only.
	Catalog func(volumeID string) volimg.ChunkCatalog
	// IndexCheckEvery: one drive merge in this many checks its indexes
	// against full walks of their images (indexcheck.go); 0 is 32, below 0
	// never. IndexCheckMaxEntries skips heads with more entries (0: 200k).
	// The check is an audit run after the merge, outside the volume's lock,
	// that only logs; IndexCheckEnforce runs it inside the merge instead
	// and fails a merge whose index differs.
	IndexCheckEvery      int
	IndexCheckMaxEntries int64
	IndexCheckEnforce    bool
	// Grants verifies X-Pt-Vol-Grant. Nil refuses every HTTP request until
	// SetGrantKeys installs the keys.
	Grants *GrantVerifier
	Logf   func(format string, args ...any)
}

// CPClient is the one host->CP call the gateway makes itself.
type CPClient interface {
	CompleteMerge(ctx context.Context, body MergeComplete) (MergeCompleteResp, error)
}

// Gateway serves every volume whose gateway_host_id is this host.
type Gateway struct {
	cfg     Config
	locks   sync.Map // volumeID -> *volLock (health.go)
	uploads *uploadTable
	grants  atomic.Pointer[GrantVerifier]
	// mergeReads: volumeID -> the head blocks the volume's last merge read
	// on demand ([]int64), read ahead by the next one.
	mergeReads sync.Map
	// subs serializes the builds of one derived sub_path image and bounds a
	// volume's concurrent builds, apart from the volume lock (subimage.go).
	subs subLocks
	// subNoReadAhead turns a sub_path build's read-ahead off (tests compare
	// the two).
	subNoReadAhead bool
	// subDeltaCheckEvery overrides subDeltaCheckEvery (tests: 1 checks
	// every delta derivation).
	subDeltaCheckEvery int
	// audits runs the sampled index checks of published merges.
	audits indexAudits
}

// New builds a gateway.
func New(cfg Config) (*Gateway, error) {
	if cfg.Store == nil {
		return nil, errors.New("volgw: a block store is required")
	}
	if cfg.Helper == "" {
		cfg.Helper = volimg.DefaultHelper
	}
	if cfg.Parallelism <= 0 {
		cfg.Parallelism = 64
	}
	if cfg.ScratchLimit <= 0 {
		cfg.ScratchLimit = 2 << 30
	}
	if cfg.SubdirMaxBytes <= 0 {
		cfg.SubdirMaxBytes = 10 << 30
	}
	if cfg.Logf == nil {
		cfg.Logf = log.Printf
	}
	g := &Gateway{cfg: cfg, uploads: newUploadTable(cfg.ScratchDir)}
	if cfg.Grants != nil {
		g.grants.Store(cfg.Grants)
	}
	return g, nil
}

// SetGrantKeys installs (or rotates) the keys grants are verified with, for
// grants addressed to hostID. The control plane sends them on every
// heartbeat; until the first one arrives every HTTP request is refused.
func (g *Gateway) SetGrantKeys(keys map[string][]byte, hostID string) error {
	if v := g.grants.Load(); v != nil && v.hostID == hostID {
		return v.SetKeys(keys)
	}
	v, err := NewGrantVerifier(keys, hostID)
	if err != nil {
		return err
	}
	g.grants.Store(v)
	return nil
}

// MutateLockWait bounds how long an API write waits for the volume's lock.
// A merge of a large batch holds it for minutes; a write that waited the
// whole merge out (as a plain mutex made it) answered after the caller's
// proxy had given up (a 504 at 90 s), and then still ran, holding the lock
// again for nothing: an hour of every write timing out on one volume while a
// fork of it took writes in under a second. Refused now with a retryable
// 503, it is retried once the merge is done.
var MutateLockWait = 20 * time.Second

// ---- errors ----

// Error is an API error with the contract's code (section 4.5) and extras.
type Error struct {
	Status int
	Code   string
	Msg    string
	Extra  map[string]any
	cause  error
}

func (e *Error) Error() string { return e.Code + ": " + e.Msg }

// Unwrap is the error the answer was made from, if any.
func (e *Error) Unwrap() error { return e.cause }

func apiErr(status int, code, msg string, extra map[string]any) *Error {
	return &Error{Status: status, Code: code, Msg: msg, Extra: extra}
}

func badRequest(msg string) *Error { return apiErr(400, "bad_request", msg, nil) }

// ext4Refused is the answer to a files call on an image whose ext4 the host
// cannot handle (volimg.FilesRefusal): final until the guest turns the
// feature off, so never retryable; extra adds to it (a merge's job).
func ext4Refused(err error, extra map[string]any) *Error {
	x := map[string]any{"retryable": false}
	for k, v := range extra {
		x[k] = v
	}
	ae := apiErr(http.StatusConflict, "ext4_feature_unsupported", err.Error(), x)
	ae.cause = err
	return ae
}

func pathNotFound(p string) *Error {
	return apiErr(404, "path_not_found", "path not found", map[string]any{"path": "/" + p})
}

func pathExists(p string) *Error {
	return apiErr(409, "path_exists", "path exists", map[string]any{"path": "/" + p})
}

func notADir(p string) *Error {
	return apiErr(409, "not_a_directory", "a parent is not a directory", map[string]any{"path": "/" + p})
}

func isADir(p string) *Error {
	return apiErr(409, "is_a_directory", "the destination is a directory; an overwrite never replaces a directory, remove it first", map[string]any{"path": "/" + p})
}

func notAFile(p string, t uint8) *Error {
	return apiErr(409, "not_a_file", "not a regular file", map[string]any{"path": "/" + p, "type": typeName(t)})
}

// fsErr maps a pt-volfs errno onto an API error for path p.
func fsErr(err error, p string) error {
	var ae *Error
	if errors.As(err, &ae) {
		return err
	}
	switch {
	case errors.Is(err, syscall.ENOENT):
		return pathNotFound(p)
	case errors.Is(err, syscall.EEXIST):
		return pathExists(p)
	case errors.Is(err, syscall.ENOTDIR):
		return notADir(p)
	case errors.Is(err, syscall.ENOTEMPTY):
		return apiErr(409, "directory_not_empty", "directory not empty", map[string]any{"path": "/" + p})
	case errors.Is(err, syscall.ENOSPC), errors.Is(err, volimg.ErrScratchFull):
		return apiErr(403, "quota_exceeded", "the volume is full", map[string]any{"limit": "bytes"})
	}
	return err
}

// ErrorResult renders an error as a host command result (contract 5, "Host
// error mapping"): {code, error, ...extra} for an API error such as
// sub_path_too_large, so the CP can answer with the same code.
func ErrorResult(err error) (map[string]any, bool) {
	var ae *Error
	if !errors.As(err, &ae) {
		return nil, false
	}
	out := map[string]any{"code": ae.Code, "error": ae.Msg}
	for k, v := range ae.Extra {
		out[k] = v
	}
	return out, true
}

func typeName(t uint8) string {
	switch t {
	case volimg.TypeFile:
		return "file"
	case volimg.TypeDir:
		return "dir"
	case volimg.TypeSymlink:
		return "symlink"
	}
	return "other"
}

// ---- mutation session ----

// session is one open scratch image over a base commit.
type session struct {
	g        *Gateway
	ctx      context.Context
	org, vol string
	base     volimg.CommitRef
	baseIdx  *volimg.Index
	img      *volimg.Layered
	fs       *volimg.Volfs
	commitID string
	nowNs    int64
	ws       volimg.WriteStats

	vids     map[string][16]byte // path -> vid its final entry carries
	removed  map[string]bool     // base subtrees to drop from the index
	walks    map[string][16]byte // fs subtrees to re-list (moved or copied dirs)
	parents  map[string]bool     // dirs whose mtime moves to now
	keepVids map[string]bool     // dirs re-read for size only (merge)
	// checkIndex compares the published index with a full walk of the
	// image (a sampled drive merge, indexcheck.go).
	checkIndex bool
	diverged   int // indexes the check found diverged (not inherited)
	// verify, when set, checks the built index before the result's root
	// objects are published (a sampled delta derivation, subimage.go).
	verify func(idx *volimg.Index) error
	// Paths an overwrite removed (a write, copy, move or upload), reported
	// with the commit; the list is capped, the count is not.
	overwritten      []volimg.Report
	overwrittenCount int
	started          time.Time
	steps            stepTimer
	// planned and applied count a merge's plan actions, for its [perf] line.
	planned, applied int
}

// stepTimer times the steps of one gateway operation for its [perf] line.
type stepTimer struct {
	last time.Time
	b    []byte
}

func (t *stepTimer) mark(step string) {
	now := time.Now()
	if !t.last.IsZero() {
		t.b = fmt.Appendf(t.b, " %s=%dms", step, now.Sub(t.last).Milliseconds())
	}
	t.last = now
}

func (g *Gateway) open(ctx context.Context, org, vol string, base volimg.CommitRef, commitID string) (*session, error) {
	var st stepTimer
	st.mark("")
	img, err := volimg.LoadImage(ctx, g.cfg.Store, org, vol, base)
	if err != nil {
		return nil, fmt.Errorf("volgw: base image: %w", err)
	}
	st.mark("image")
	idx, err := volimg.LoadIndex(ctx, g.cfg.Store, org, vol, base)
	if err != nil {
		return nil, fmt.Errorf("volgw: base index: %w", err)
	}
	st.mark("index")
	s, err := g.openOn(ctx, org, vol, base, img, idx, commitID)
	if s != nil {
		s.steps.b = append(st.b, s.steps.b...)
	}
	return s, err
}

func (g *Gateway) openOn(ctx context.Context, org, vol string, base volimg.CommitRef, img *volimg.ImageMap, idx *volimg.Index, commitID string) (*session, error) {
	s := &session{g: g, ctx: ctx, org: org, vol: vol, base: base, baseIdx: idx, commitID: commitID,
		nowNs: time.Now().UnixNano(), vids: map[string][16]byte{}, removed: map[string]bool{},
		walks: map[string][16]byte{}, parents: map[string]bool{}, keepVids: map[string]bool{}, started: time.Now()}
	s.steps.mark("")
	s.img = volimg.NewLayered(ctx, g.cfg.Store, org, img, g.cfg.ScratchLimit)
	fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: g.cfg.Helper, RW: true}, s.img)
	if errors.Is(err, volimg.ErrUnsupportedExt4) {
		return nil, ext4Refused(err, nil)
	}
	if err != nil {
		return nil, fmt.Errorf("volgw: pt-volfs: %w", err)
	}
	s.fs = fs
	s.steps.mark("volfs")
	return s, nil
}

func (s *session) abort() {
	if s.fs != nil {
		s.fs.Kill()
		s.fs = nil
	}
}

func (s *session) vid() [16]byte { return volimg.VidOf(s.commitID) }

func (s *session) attrs(mode uint32) volimg.Attrs {
	return volimg.Attrs{Mode: mode, AtimeNs: s.nowNs, MtimeNs: s.nowNs, CtimeNs: s.nowNs}
}

// touch records a path whose final entry must be re-read and indexed.
func (s *session) touch(p string, vid [16]byte) { s.vids[p] = vid }

// mkdirs creates every missing dir of p (p included), failing when a
// component exists and is not a dir.
func (s *session) mkdirs(p string) error {
	if p == "" {
		return nil
	}
	parts := splitPath(p)
	cur := ""
	for _, c := range parts {
		next := volimg.Join(cur, c)
		e, err := s.fs.Stat(next)
		switch {
		case err == nil && e.Type == volimg.TypeDir:
		case err == nil:
			return notADir(next)
		case errors.Is(err, syscall.ENOENT):
			if _, err := s.fs.Mkdir(next, s.attrs(0o755)); err != nil {
				return fsErr(err, next)
			}
			s.touch(next, s.vid())
			s.parents[cur] = true
		default:
			return fsErr(err, next)
		}
		cur = next
	}
	return nil
}

func splitPath(p string) []string {
	if p == "" {
		return nil
	}
	var out []string
	start := 0
	for i := 0; i <= len(p); i++ {
		if i == len(p) || p[i] == '/' {
			out = append(out, p[start:i])
			start = i + 1
		}
	}
	return out
}

// CommitOut is what a published mutation or merge produced (the CP needs all
// of it for the commit CAS).
type CommitOut struct {
	Commit       volimg.CommitRef `json:"commit"`
	Base         volimg.CommitRef `json:"base"`
	BaseCommitID string           `json:"baseCommitId"`
	LogicalBytes int64            `json:"logicalBytes"`
	FileCount    int64            `json:"fileCount"`
	Stats        map[string]any   `json:"stats"`
	// Overwritten lists what an overwrite replaced (reason "replaced").
	Overwritten      []volimg.Report `json:"overwritten,omitempty"`
	OverwrittenCount int             `json:"overwrittenCount,omitempty"`
}

// finish re-reads every touched entry, flushes the fs, checks it, and
// publishes image and index into dir in one parallel upload wave.
func (s *session) finish(dir string, fsck bool) (CommitOut, error) {
	defer s.abort()
	s.steps.mark("apply")
	defer func() {
		s.g.cfg.Logf("[perf] volgw %s %s%s total=%dms", s.vol, s.commitID, s.steps.b, time.Since(s.started).Milliseconds())
	}()
	var out CommitOut
	var ops []volimg.EntryOp
	vid := s.vid()

	// Parent dirs of this commit's creates and removes get mtime = now.
	for p := range s.parents {
		if _, ok := s.vids[p]; ok && !s.keepVids[p] {
			continue
		}
		e, err := s.fs.Stat(p)
		if err != nil {
			continue
		}
		a := volimg.AttrsOf(e)
		a.MtimeNs, a.CtimeNs = s.nowNs, s.nowNs
		if _, err := s.fs.SetAttr(p, a, false, nil); err != nil {
			return out, fsErr(err, p)
		}
		s.touch(p, vid)
	}

	// Removed base subtrees first: puts below override re-created paths.
	for r := range s.removed {
		err := s.baseIdx.Walk(s.ctx, r, func(e *volimg.Entry) bool {
			ops = append(ops, volimg.EntryOp{Del: true, Path: e.Path})
			return true
		})
		if err != nil {
			return out, err
		}
	}
	for r, v := range s.walks {
		if err := s.walkFS(r, v, &ops); err != nil {
			return out, err
		}
	}
	paths := make([]string, 0, len(s.vids))
	for p := range s.vids {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	for _, p := range paths {
		e, err := s.fs.Stat(p)
		if err != nil {
			if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ENOTDIR) {
				ops = append(ops, volimg.EntryOp{Del: true, Path: p})
				continue
			}
			return out, err
		}
		e.Path = p
		e.Vid = s.vids[p]
		if s.keepVids[p] {
			if old, ok, err := s.baseIdx.Lookup(s.ctx, p); err == nil && ok {
				e.Vid = old.Vid
			}
		}
		ops = append(ops, volimg.EntryOp{Entry: e})
		if len(ops)%1024 == 0 {
			volimg.Progressed(s.ctx) // a merge's lease (lease.go) sees the re-read move
		}
	}
	s.steps.mark("entries")
	if err := s.fs.Flush(); err != nil {
		return out, fmt.Errorf("volgw: flush: %w", err)
	}
	if fsck {
		if err := s.fs.Fsck(); err != nil {
			return out, fmt.Errorf("volgw: fsck of the result failed: %w", err)
		}
	}
	var full []volimg.EntryOp
	if s.checkIndex {
		var err error
		if full, err = volimg.FullIndex(s.ctx, s.fs, vid); err != nil {
			if s.g.cfg.IndexCheckEnforce {
				return out, fmt.Errorf("volgw: index check: %w", err)
			}
			s.g.cfg.Logf("[volgw] %s index check of merge %s skipped: full walk: %v", s.vol, s.commitID, err)
			s.checkIndex = false
		} else {
			s.steps.mark("fullIndex")
		}
	}
	sf, err := s.fs.StatFS()
	if err != nil {
		return out, err
	}
	_, lfErr := s.fs.Stat(volimg.LostFound)
	if err := s.fs.Close(); err != nil {
		s.fs = nil
		return out, fmt.Errorf("volgw: close: %w", err)
	}
	s.fs = nil
	s.steps.mark("close")

	m, imageSha, ups, pst, err := s.img.Prepare(s.ctx, dir)
	if err != nil {
		return out, err
	}
	s.steps.mark("prepare")
	idx, iups, err := volimg.BuildIndex(s.ctx, s.g.cfg.Store, s.org, s.baseIdx, ops)
	if err != nil {
		return out, err
	}
	s.steps.mark("buildIndex")
	if s.checkIndex {
		if err := s.checkResult(idx, full); err != nil {
			return out, err
		}
		s.steps.mark("indexCheck")
	}
	ups = append(ups, iups...)
	ups = append(ups, volimg.Upload{File: dir + "/index.bin", Raw: idx.Raw})
	if s.verify != nil {
		// Everything but the two root objects first, then the check, then
		// the roots: a result the check refuses is never at dir, where a
		// later request would find it cached.
		var roots, rest []volimg.Upload
		for _, u := range ups {
			if u.File == dir+"/image.json" || u.File == dir+"/index.bin" {
				roots = append(roots, u)
			} else {
				rest = append(rest, u)
			}
		}
		if _, err := volimg.UploadAll(s.ctx, s.g.cfg.Store, s.org, rest, s.g.cfg.Parallelism); err != nil {
			return out, fmt.Errorf("volgw: upload: %w", err)
		}
		if err := s.verify(idx); err != nil {
			return out, err
		}
		ups = roots
	}
	res, err := volimg.UploadAll(s.ctx, s.g.cfg.Store, s.org, ups, s.g.cfg.Parallelism)
	if err != nil {
		return out, fmt.Errorf("volgw: upload: %w", err)
	}
	s.steps.b = fmt.Appendf(s.steps.b, " uploads=%d", len(ups))
	s.steps.mark("upload")
	changed, deleted := 0, 0
	for _, op := range ops {
		if op.Del {
			deleted++
		} else {
			changed++
		}
	}
	out.Commit = volimg.CommitRef{CommitID: s.commitID, ImageSha: imageSha, IndexSha: idx.Sha, SizeBytes: m.Desc.SizeBytes}
	out.Base = s.base
	out.BaseCommitID = s.base.CommitID
	out.LogicalBytes = sf.UsedBytes()
	out.FileCount = volimg.EntryFileCount(idx, lfErr == nil)
	out.Overwritten, out.OverwrittenCount = s.overwritten, s.overwrittenCount
	out.Stats = map[string]any{
		"changed_paths":   changed,
		"deleted_paths":   deleted,
		"dirty_blocks":    pst.DirtyBlocks,
		"shared_blocks":   pst.SharedBlocks,
		"uploaded_blocks": res.Blocks,
		"uploaded_bytes":  res.Bytes,
		"duration_ms":     time.Since(s.started).Milliseconds(),
	}
	return out, nil
}

// walkFS indexes every entry under root as it now is in the image.
func (s *session) walkFS(root string, vid [16]byte, ops *[]volimg.EntryOp) error {
	e, err := s.fs.Stat(root)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) {
			return nil
		}
		return err
	}
	e.Path, e.Vid = root, vid
	*ops = append(*ops, volimg.EntryOp{Entry: e})
	if e.Type != volimg.TypeDir {
		return nil
	}
	type item struct {
		path string
		ino  uint32
	}
	stack := []item{{root, uint32(e.Ino)}}
	paths := volimg.NewPathBudget()
	for len(stack) > 0 {
		it := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		des, err := s.fs.ReadDir(it.ino)
		if err != nil {
			return err
		}
		inos := make([]uint32, len(des))
		for i, d := range des {
			inos[i] = d.Ino
		}
		ents, err := s.fs.IGetN(inos)
		if err != nil {
			return err
		}
		for i, d := range des {
			if ents[i] == nil {
				continue
			}
			p, ok, err := paths.Join(it.path, d.Name)
			if err != nil {
				return err
			}
			if !ok {
				continue // too long for the index: neither it nor its subtree is built
			}
			ce := ents[i]
			ce.Path, ce.Vid = p, vid
			*ops = append(*ops, volimg.EntryOp{Entry: ce})
			if ce.Type == volimg.TypeDir {
				stack = append(stack, item{ce.Path, d.Ino})
			}
		}
	}
	return nil
}

// statusOf picks the HTTP status for an error.
func statusOf(err error) int {
	var ae *Error
	if errors.As(err, &ae) {
		return ae.Status
	}
	// The store or the network failing (a DNS or S3 outage) is a retryable
	// 503, not a 500 that reads like a bug in the request.
	if transientErr(err) {
		return http.StatusServiceUnavailable
	}
	return http.StatusInternalServerError
}

// BlockStore is the object store the gateway reads commits from.
func (g *Gateway) BlockStore() volimg.BlockStore { return g.cfg.Store }
