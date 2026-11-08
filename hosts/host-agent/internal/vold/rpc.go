//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The daemon runs in its own process so a host-agent restart never stalls a
// device: host-agent drives it over a unix socket with this small JSON API.

// MountInfo is a mount as the RPC reports it.
type MountInfo struct {
	MountStats
	VolumeID  string    `json:"volumeId"`
	OrgID     string    `json:"orgId"`
	MountPath string    `json:"mountPath"`
	SubPath   string    `json:"subPath"`
	BaseRef   CommitRef `json:"baseRef"`
	Mounted   CommitRef `json:"mountedCommit"`
	Policy    Policy    `json:"policy"`
	Orphan    bool      `json:"orphan,omitempty"`
	// View: a read-only view whose device takes a catch-up's writes; Mounted
	// is then the commit its files show.
	View bool `json:"view,omitempty"`
	// Drive: a read/write mount of a drive-mode volume (VolMount.Drive).
	Drive bool `json:"drive,omitempty"`
	// Toward: a view's unfinished catch-ups (mountState.Toward).
	Toward []CommitRef `json:"toward,omitempty"`
	// PendingJobIDs are the merge jobs of side commits not yet seen on head.
	PendingJobIDs []string `json:"pendingJobIds,omitempty"`
	// LogApplied: what the drive change log last did at paths of this mount
	// that head may not show yet (see Mount.LogApplied).
	LogApplied []AdoptEntry `json:"logApplied,omitempty"`
	// Stale: /v1/stats found the mount's state locked (a state.json write in
	// progress) and reports the state as last published; counters are live.
	// StaleMs: for how long that lock has kept the report from refreshing,
	// so a lock held for good (a wedged mount) is told from a slow write.
	Stale   bool  `json:"stale,omitempty"`
	StaleMs int64 `json:"staleMs,omitempty"`
}

// Info describes a mount for the RPC.
func (m *Mount) Info() MountInfo {
	st, v, _ := m.stats(true)
	return infoOf(st, v, m.LogApplied())
}

// InfoNow is Info without waiting on any of the mount's locks: what
// /v1/stats reports, so one mount stuck in a slow state write never holds up
// the daemon's health report (see stView).
func (m *Mount) InfoNow() MountInfo {
	st, v, stale := m.stats(false)
	logs, logStale := m.logAppliedNow()
	mi := infoOf(st, v, logs)
	mi.Stale = stale || logStale
	now := time.Now()
	if stale {
		mi.StaleMs = now.Sub(v.At).Milliseconds()
	}
	if t := m.logSeen.Load(); logStale && t > 0 {
		if age := (now.UnixNano() - t) / int64(time.Millisecond); age > mi.StaleMs {
			mi.StaleMs = age
		}
	}
	return mi
}

func infoOf(s MountStats, v *stView, logs []AdoptEntry) MountInfo {
	return MountInfo{MountStats: s, VolumeID: v.VolumeID, OrgID: v.OrgID, MountPath: v.MountPath,
		SubPath: v.SubPath, BaseRef: v.BaseRef, Mounted: v.Mounted, Policy: v.Policy, Orphan: v.Orphan,
		View: v.LocalWrites, Drive: v.Drive, Toward: append([]CommitRef(nil), v.Toward...),
		PendingJobIDs: append([]string(nil), v.PendingJobIDs...), LogApplied: logs}
}

// ServerHooks lets the process that embeds the server react to control calls.
type ServerHooks struct {
	Version   string
	Configure func(raw json.RawMessage) error
	// Handoff is called after the handoff reply is written, with how long
	// the commits in flight get to finish on their own (Daemon.Handoff).
	Handoff func(drain time.Duration)
}

// Server serves the daemon's RPC.
type Server struct {
	d     *Daemon
	hooks ServerHooks

	mu     sync.Mutex
	thaws  map[string]func(bool)
	timers map[string]*time.Timer

	// recovering: Daemon.Recover is still bringing mounts back.
	recovering atomic.Bool
}

// SetRecovering has the server answer only version, config and handoff while
// v (every other call gets ErrRecovering): until Daemon.Recover returns, a
// mount still waiting for its device is in no listing, and a caller would take
// it for gone. The version answer says so, so the host-agent knows the daemon
// is alive but not yet to be used.
func (s *Server) SetRecovering(v bool) { s.recovering.Store(v) }

// NewServer wraps a daemon.
func NewServer(d *Daemon, hooks ServerHooks) *Server {
	return &Server{d: d, hooks: hooks, thaws: map[string]func(bool){}, timers: map[string]*time.Timer{}}
}

type rpcError struct {
	Error     string   `json:"error"`
	Code      string   `json:"code,omitempty"`
	Retryable bool     `json:"retryable,omitempty"`
	Holders   []Holder `json:"holders,omitempty"`
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	var ce *CodedError
	status := http.StatusInternalServerError
	body := rpcError{Error: err.Error()}
	switch {
	case errors.As(err, &ce):
		body.Code, body.Retryable, body.Holders = ce.Code, ce.Retryable, ce.Holders
		status = http.StatusConflict
	case errors.Is(err, ErrNotFound):
		status = http.StatusNotFound
	case errors.Is(err, ErrClosed):
		status = http.StatusGone
	}
	if body.Code == "" && status == http.StatusInternalServerError {
		body.Code, body.Retryable = "commit_failed", true
	}
	writeJSON(w, status, body)
}

// Serve listens on the unix socket at path until ctx ends.
func (s *Server) Serve(ctx context.Context, path string) error {
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	_ = os.Chmod(path, 0o600)
	srv := &http.Server{Handler: s, ReadHeaderTimeout: 10 * time.Second}
	go func() { <-ctx.Done(); _ = srv.Close() }()
	err = srv.Serve(ln)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func decode(r *http.Request, v any) error {
	if r.Body == nil {
		return nil
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, maxRequestBytes+1))
	if err == nil && len(b) > maxRequestBytes {
		return fmt.Errorf("vold: request body over %d bytes", maxRequestBytes)
	}
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(b)) == 0 {
		return nil
	}
	return json.Unmarshal(b, v)
}

// maxRequestBytes bounds a request body.
const maxRequestBytes = 8 << 20

type genReq struct {
	Gen     int        `json:"gen,omitempty"`
	Opts    CommitOpts `json:"opts,omitempty"`
	Discard bool       `json:"discard,omitempty"`
	Orphan  bool       `json:"orphan,omitempty"`
	// NoGuest ends a pause freeze without calling the guest: its VM is down.
	NoGuest bool `json:"noGuest,omitempty"`
	// Adopt (POST mounts/<id>/adopt): files a drive-mode sync copied in.
	Adopt []AdoptEntry `json:"adopt,omitempty"`
	// Placed (POST mounts/<id>/placed): adopted copies now in place.
	Placed []AdoptEntry `json:"placed,omitempty"`
	// FromHead (POST mounts/<id>/fromhead): shas of head's blocks a sync is
	// about to copy in (Mount.FromHead).
	FromHead []string `json:"fromHead,omitempty"`
	// HoldMs (POST mounts/<id>/hold): hold commits this long, 0 releases.
	HoldMs int64 `json:"holdMs,omitempty"`
	// KeepView (close): keep a read-only view's overlay for a memory resume.
	KeepView bool `json:"keepView,omitempty"`
	// Ref (POST mounts/<id>/mounted): the commit a read-only view now shows,
	// or with Toward, the one its catch-up is about to write.
	Ref    *CommitRef `json:"ref,omitempty"`
	Toward bool       `json:"toward,omitempty"`
	// Holder names whose hold HoldMs sets or releases ("" is the unnamed one).
	Holder string `json:"holder,omitempty"`
	// RpoTargetS (POST mounts/<id>/rpo): the mount's bounded RPO from now on
	// (Mount.SetRpoTarget): seconds, -1 off, 0 the host's default.
	RpoTargetS *int64 `json:"rpoTargetS,omitempty"`
	// Format (POST mounts/<id>/format): the format the mount commits in from
	// its next commit boundary (Mount.SetFormat).
	Format int `json:"format,omitempty"`
	// ReleaseAll (POST mounts/<id>/hold) ends every holder's hold.
	ReleaseAll bool `json:"releaseAll,omitempty"`
	// Reason (POST mounts/<id>/wedge): why the host agent fences the mount.
	Reason string `json:"reason,omitempty"`
	// AckBehind (POST mounts/<id>/flush): a stop's flush that may be
	// answered before the head CAS (Mount.AwaitFlushedBehind).
	AckBehind bool `json:"ackBehind,omitempty"`
}

func (s *Server) mount(id string, gen int) (*Mount, error) {
	var m *Mount
	var ok bool
	if gen > 0 {
		m, ok = s.d.GetGen(id, gen)
	} else {
		m, ok = s.d.Get(id)
	}
	if !ok {
		return nil, ErrNotFound
	}
	if m.reopened.Load() {
		// An Open is taking this closed generation over: nothing may act on
		// the Mount it replaces (Daemon.Open).
		return nil, ErrReopening
	}
	return m, nil
}

// ServeHTTP implements the RPC.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// A call that reads a mount's epoch files (stats, a commit run inline)
	// and faults panics: net/http recovers it and drops the connection, and
	// the daemon keeps serving every other mount.
	defer faultsAsPanics()()
	p := strings.TrimPrefix(r.URL.Path, "/v1/")
	recovering, handingOff := s.recovering.Load(), s.d.handoff.Load()
	// A pause's thaw is still served while handing off: it only ends a
	// freeze, and the handoff waits for every freeze to end (Shutdown).
	thaw := handingOff && strings.HasPrefix(p, "mounts/") && strings.HasSuffix(p, "/thaw") && r.Method == http.MethodPost
	if (recovering || handingOff) && !thaw && p != "version" && p != "config" && p != "handoff" {
		if handingOff {
			writeErr(w, ErrHandingOff)
		} else {
			writeErr(w, ErrRecovering)
		}
		return
	}
	switch {
	case p == "version":
		// Takes no lock: the supervisor's liveness check.
		writeJSON(w, 200, map[string]any{"version": s.hooks.Version, "pid": os.Getpid(), "bootId": s.d.bootID, "recovering": recovering,
			"handingOff": handingOff})
	case p == "config" && r.Method == http.MethodPost:
		var raw json.RawMessage
		if err := decode(r, &raw); err != nil {
			writeErr(w, err)
			return
		}
		if s.hooks.Configure != nil {
			if err := s.hooks.Configure(raw); err != nil {
				writeErr(w, err)
				return
			}
		}
		writeJSON(w, 200, map[string]any{})
	case p == "handoff" && r.Method == http.MethodPost:
		var req handoffReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		drain := HandoffDrain
		if req.Quick {
			drain = 0
		}
		// Set before the reply: a version probe after it says so, and no
		// mount call is served from here on.
		s.d.handoff.Store(true)
		writeJSON(w, 200, map[string]any{})
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		if s.hooks.Handoff != nil {
			go s.hooks.Handoff(drain)
		}
	case p == "stats":
		var ms []MountInfo
		var overlay int64
		for _, m := range s.d.All() {
			mi := m.InfoNow() // never waits on a mount's lock
			overlay += mi.DirtyBytes + mi.NoiseBytes
			ms = append(ms, mi)
		}
		writeJSON(w, 200, map[string]any{"l1Bytes": s.d.l1.Bytes(), "l1MaxBytes": s.d.l1.Max(), "l1PinnedBytes": s.d.l1.PinnedBytes(),
			"overlayBytes": overlay, "mounts": ms})
	case p == "s3share" && r.Method == http.MethodPost:
		// The host-agent lowers the daemon's share of the host's S3 request
		// budget while deadline-bound snapshot and archive uploads run.
		var req struct {
			Fraction float64 `json:"fraction"`
		}
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		s.d.SetS3Share(req.Fraction)
		writeJSON(w, 200, map[string]any{})
	case p == "l1/evict" && r.Method == http.MethodPost:
		var req struct {
			Target int64 `json:"target"`
		}
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"freed": s.d.l1.EvictTo(max(req.Target, 0))})
	case p == "block" && r.Method == http.MethodGet:
		// The gateway's fallback for a block not in S3 yet.
		b, err := s.d.BlockFor(r.Context(), r.URL.Query().Get("org"), r.URL.Query().Get("sha"))
		if err != nil {
			writeJSON(w, 404, rpcError{Error: err.Error(), Code: "not_found"})
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(b)
	case p == "l2/flush" && r.Method == http.MethodPost:
		// volume.flush_l2: blocks another host fast-acked and never stored.
		var req struct {
			OrgID  string   `json:"orgId"`
			L2Node string   `json:"l2Node"`
			Blocks []string `json:"blocks"`
		}
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		res, err := s.d.FlushL2(r.Context(), req.OrgID, req.L2Node, req.Blocks)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, res)
	case p == "land" && r.Method == http.MethodPost:
		// volume.land: another host's stop commit, from its landing record.
		var req LandReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		res, err := s.d.Land(r.Context(), req)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, res)
	case p == "open" && r.Method == http.MethodPost:
		var spec MountSpec
		if err := decode(r, &spec); err != nil {
			writeErr(w, err)
			return
		}
		m, err := s.d.Open(r.Context(), spec)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, m.Info())
	case p == "mounts":
		sbx := r.URL.Query().Get("sandbox")
		var out []MountInfo
		for _, m := range s.d.All() {
			if sbx == "" || m.SandboxID() == sbx {
				out = append(out, m.Info())
			}
		}
		writeJSON(w, 200, out)
	case strings.HasPrefix(p, "mounts/"):
		s.serveMount(w, r, strings.TrimPrefix(p, "mounts/"))
	case p == "prewarm" && r.Method == http.MethodPost:
		// volume.prewarm: pull a commit's blocks into L1 ahead of its reads.
		var req PrewarmReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		res, err := s.d.Prewarm(r.Context(), req)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, res)
	case p == "index" && r.Method == http.MethodPost:
		// volume.index: build a commit's missing file index (asyncindex.go).
		var req IndexCommitReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		n, err := s.d.IndexCommit(req)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]int{"queued": n})
	case p == "shares" || strings.HasPrefix(p, "shares/"):
		if s.d.shares == nil {
			writeJSON(w, 404, rpcError{Error: "node shares are not served here"})
			return
		}
		s.d.shares.ServeHTTP(w, r)
	case p == "replicas" && r.Method == http.MethodGet:
		out, err := s.d.Replicas()
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, out)
	case p == "replicas/open" && r.Method == http.MethodPost:
		var spec ReplicaSpec
		if err := decode(r, &spec); err != nil {
			writeErr(w, err)
			return
		}
		ri, err := s.d.OpenReplica(r.Context(), spec)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, ri)
	case p == "replicas/close" && r.Method == http.MethodPost:
		var req ReplicaCloseReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		res, err := s.d.CloseReplica(r.Context(), req)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, res)
	default:
		writeJSON(w, 404, rpcError{Error: "no such route"})
	}
}

func (s *Server) serveMount(w http.ResponseWriter, r *http.Request, rest string) {
	id, action, _ := strings.Cut(rest, "/")
	var req genReq
	if r.Method == http.MethodPost {
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
	} else if g := r.URL.Query().Get("gen"); g != "" {
		req.Gen, _ = strconv.Atoi(g)
	}
	m, err := s.mount(id, req.Gen)
	if err != nil {
		writeErr(w, err)
		return
	}
	switch action {
	case "":
		writeJSON(w, 200, m.Info())
	case "commit":
		res, err := m.Commit(r.Context(), nil, req.Opts)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, res)
	case "freeze":
		thaw, frozen, err := m.FreezeForPause(r.Context(), s.d.guest())
		if err != nil {
			writeErr(w, err)
			return
		}
		if !frozen {
			writeJSON(w, 200, map[string]any{"frozen": false})
			return
		}
		if r.Context().Err() != nil {
			// The caller gave up and runs on as if this volume were never
			// frozen: nobody would end this freeze but the timer below.
			thaw(true)
			writeJSON(w, 200, map[string]any{"frozen": false})
			return
		}
		k := m.key()
		s.mu.Lock()
		if old := s.thaws[k]; old != nil {
			old(true)
		}
		s.thaws[k] = thaw
		// Never hold a freeze past the guest's own watchdog.
		s.timers[k] = time.AfterFunc(PauseFreezeHold+5*time.Second, func() { s.thaw(k, true) })
		s.mu.Unlock()
		writeJSON(w, 200, map[string]any{"frozen": true})
	case "thaw":
		s.thaw(m.key(), !req.NoGuest)
		writeJSON(w, 200, map[string]any{})
	case "wedge":
		// Takes none of the mount's locks: it is sent for a mount whose
		// state lock is held for good. A root disk is never fenced
		// (Wedge): fenced false.
		writeJSON(w, 200, map[string]any{"fenced": m.Wedge(req.Reason) || m.wedged.Load()})
	case "folders":
		writeJSON(w, 200, m.AdoptedFolders())
	case "adopt":
		m.Adopt(req.Adopt)
		writeJSON(w, 200, map[string]any{})
	case "placed":
		m.Placed(req.Placed)
		writeJSON(w, 200, map[string]any{})
	case "fromhead":
		shas := make([]Sha, 0, len(req.FromHead))
		for _, h := range req.FromHead {
			if s, err := ParseSha(h); err == nil {
				shas = append(shas, s)
			}
		}
		m.FromHead(shas)
		writeJSON(w, 200, map[string]any{})
	case "rpo":
		if req.RpoTargetS == nil {
			writeErr(w, fmt.Errorf("vold: rpo needs rpoTargetS"))
			return
		}
		if err := m.SetRpoTarget(*req.RpoTargetS); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"rpoTargetS": m.RpoTarget()})
	case "format":
		f, err := m.SetFormat(r.Context(), req.Format)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"format": f})
	case "hold":
		if req.ReleaseAll {
			m.ReleaseHolds()
		} else {
			m.HoldFor(req.Holder, time.Duration(req.HoldMs)*time.Millisecond)
		}
		writeJSON(w, 200, map[string]any{})
	case "mounted":
		if req.Ref == nil {
			writeErr(w, fmt.Errorf("vold: mounted needs a ref"))
			return
		}
		set := m.SetMounted
		if req.Toward {
			set = m.AddToward
		}
		if err := set(*req.Ref); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{})
	case "flush":
		flush := m.AwaitFlushed
		if req.AckBehind {
			flush = m.AwaitFlushedBehind
		}
		res, err := flush(r.Context())
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, res)
	case "close":
		s.thaw(m.key(), !req.NoGuest)
		if req.Orphan {
			m.Orphan()
		}
		err := m.Close(r.Context(), CloseOpts{Discard: req.Discard, KeepView: req.KeepView})
		if err != nil {
			writeErr(w, err)
			return
		}
		res := CloseResult{Flushed: m.isClean(), Dropped: m.Dropped()}
		if m.volGone.Load() {
			res.Code = VolumeDeletedCode
			if res.Dropped == "" { // marked gone, its warning not yet stored
				res.Dropped = ErrVolumeDeleted.Msg
			}
		}
		if !res.Flushed {
			res.DirtyBytes = m.Stats().DirtyBytes
		}
		writeJSON(w, 200, res)
	default:
		writeJSON(w, 404, rpcError{Error: "no such route"})
	}
}

func (s *Server) thaw(k string, thawGuest bool) {
	s.mu.Lock()
	f := s.thaws[k]
	delete(s.thaws, k)
	if t := s.timers[k]; t != nil {
		t.Stop()
		delete(s.timers, k)
	}
	s.mu.Unlock()
	if f != nil {
		f(thawGuest)
	}
}

// Client talks to the daemon's socket.
type Client struct {
	path string
	hc   *http.Client
}

// NewClient returns a client for the socket at path.
func NewClient(path string) *Client {
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", path)
		},
		MaxIdleConns: 16, IdleConnTimeout: 30 * time.Second,
	}
	return &Client{path: path, hc: &http.Client{Transport: tr}}
}

// daemonRestartWait bounds how long a call waits out a daemon that is being
// restarted (killed, crashed, or handing off to a new build).
const daemonRestartWait = 15 * time.Second

// callTimeout bounds a call whose context carries no deadline, so a daemon
// that accepts the connection and never answers (one mount's lock held for
// good under a call that waits on it) cannot hold its caller forever. The
// calls that move a volume's data (a commit, a close that commits, a flush,
// a prewarm, a replica's open or close, an L2 flush, a block fetch) run as
// long as that data takes and are bounded by their callers; they get none.
var callTimeout = 2 * time.Minute

// callBound is the default deadline of a call to path (0: none).
func callBound(path string) time.Duration {
	p, _, _ := strings.Cut(path, "?")
	switch p {
	case "prewarm", "index", "replicas/open", "replicas/close", "l2/flush", "land", "block":
		return 0
	}
	if rest, ok := strings.CutPrefix(p, "mounts/"); ok {
		_, action, _ := strings.Cut(rest, "/")
		switch action {
		case "commit", "close", "flush":
			return 0
		}
	}
	return callTimeout
}

func (c *Client) do(ctx context.Context, method, path string, body, out any) error {
	if _, ok := ctx.Deadline(); !ok {
		if d := callBound(path); d > 0 {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, d)
			defer cancel()
		}
	}
	var raw []byte
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		raw = b
	}
	// A call that could not even connect never reached the daemon, so it is
	// safe to send again once the supervisor has a daemon back: a sandbox
	// create or a commit then sees latency instead of failing. The liveness
	// probes (version, stats) answer at once: that failure is their signal.
	probe := path == "version" || path == "stats"
	start := time.Now()
	var resp *http.Response
	for {
		var rd io.Reader
		if raw != nil {
			rd = bytes.NewReader(raw)
		}
		req, err := http.NewRequestWithContext(ctx, method, "http://vold/v1/"+path, rd)
		if err != nil {
			return err
		}
		if raw != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err = c.hc.Do(req)
		if err == nil {
			break
		}
		if probe || !isDialFailure(err) || ctx.Err() != nil || time.Since(start) > daemonRestartWait {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(100 * time.Millisecond):
		}
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 300 {
		var e rpcError
		_ = json.Unmarshal(b, &e)
		switch {
		case resp.StatusCode == http.StatusNotFound:
			return fmt.Errorf("%w: %s", ErrNotFound, e.Error)
		case resp.StatusCode == http.StatusGone:
			return fmt.Errorf("%w: %s", ErrClosed, e.Error)
		case e.Code != "":
			return &CodedError{Code: e.Code, Msg: e.Error, Retryable: e.Retryable, Holders: e.Holders}
		}
		return fmt.Errorf("vold %s: status %d: %s", path, resp.StatusCode, b)
	}
	if out != nil {
		return json.Unmarshal(b, out)
	}
	return nil
}

// Version reports the running daemon's build and pid.
func (c *Client) Version(ctx context.Context) (version string, pid int, err error) {
	v, err := c.VersionInfo(ctx)
	return v.Version, v.Pid, err
}

// VersionReply is /v1/version's answer.
type VersionReply struct {
	Version string `json:"version"`
	Pid     int    `json:"pid"`
}

// VersionInfo asks the daemon's build and pid. The daemon takes no lock to
// answer it, so it answers under any I/O load.
func (c *Client) VersionInfo(ctx context.Context) (VersionReply, error) {
	var v VersionReply
	err := c.do(ctx, http.MethodGet, "version", nil, &v)
	return v, err
}

// DaemonStatus is what the daemon answers to a version probe.
type DaemonStatus struct {
	Version string `json:"version"`
	Pid     int    `json:"pid"`
	// Recovering: alive, but still bringing back its mounts; it serves no
	// mount call yet.
	Recovering bool `json:"recovering"`
	// HandingOff: asked to hand off, it is settling its commits in flight
	// and exits within vold.HandoffWait. It must be neither adopted nor
	// joined by another daemon.
	HandingOff bool `json:"handingOff"`
}

// Status probes the daemon: its build, pid, and whether it is still
// recovering.
func (c *Client) Status(ctx context.Context) (DaemonStatus, error) {
	var v DaemonStatus
	err := c.do(ctx, http.MethodGet, "version", nil, &v)
	return v, err
}

// Configure passes host-agent state (credentials, L2 topology) to the daemon.
func (c *Client) Configure(ctx context.Context, v any) error {
	return c.do(ctx, http.MethodPost, "config", v, nil)
}

// handoffReq is the handoff call's body. Quick: the commits in flight get
// no drain (only the submitting ones are waited for): a handoff that every
// volume call of the host waits on (a faulted mount's).
type handoffReq struct {
	Quick bool `json:"quick,omitempty"`
}

// Handoff asks the daemon to settle its commits in flight and exit, leaving
// its devices to be recovered (Daemon.Handoff).
func (c *Client) Handoff(ctx context.Context) error {
	return c.do(ctx, http.MethodPost, "handoff", nil, nil)
}

// HandoffQuick is Handoff without the drain: tries not yet submitting are
// cut at once.
func (c *Client) HandoffQuick(ctx context.Context) error {
	return c.do(ctx, http.MethodPost, "handoff", handoffReq{Quick: true}, nil)
}

// Open opens a mount.
func (c *Client) Open(ctx context.Context, spec MountSpec) (MountInfo, error) {
	var mi MountInfo
	err := c.do(ctx, http.MethodPost, "open", spec, &mi)
	return mi, err
}

// Mounts lists mounts, optionally for one sandbox.
func (c *Client) Mounts(ctx context.Context, sandboxID string) ([]MountInfo, error) {
	var out []MountInfo
	err := c.do(ctx, http.MethodGet, "mounts?sandbox="+sandboxID, nil, &out)
	return out, err
}

// Mount returns one mount (gen 0: the newest generation).
func (c *Client) Mount(ctx context.Context, id string, gen int) (MountInfo, error) {
	var mi MountInfo
	err := c.do(ctx, http.MethodGet, fmt.Sprintf("mounts/%s?gen=%d", id, gen), nil, &mi)
	return mi, err
}

// AdoptedFolders returns a mount's unsettled folder adoption records
// (Mount.AdoptedFolders). A daemon that predates it answers an error.
func (c *Client) AdoptedFolders(ctx context.Context, id string, gen int) ([]AdoptEntry, error) {
	var out []AdoptEntry
	err := c.do(ctx, http.MethodGet, fmt.Sprintf("mounts/%s/folders?gen=%d", id, gen), nil, &out)
	return out, err
}

// Commit runs a commit.
func (c *Client) Commit(ctx context.Context, id string, gen int, o CommitOpts) (CommitResult, error) {
	var res CommitResult
	err := c.do(ctx, http.MethodPost, "mounts/"+id+"/commit", genReq{Gen: gen, Opts: o}, &res)
	return res, err
}

// Freeze freezes the guest filesystem and switches the epoch for a pause.
// frozen=false: the guest could not freeze and no epoch was taken (see
// Mount.FreezeForPause).
func (c *Client) Freeze(ctx context.Context, id string, gen int) (frozen bool, err error) {
	out := struct {
		Frozen *bool `json:"frozen"`
	}{}
	if err := c.do(ctx, http.MethodPost, "mounts/"+id+"/freeze", genReq{Gen: gen}, &out); err != nil {
		return false, err
	}
	return out.Frozen == nil || *out.Frozen, nil
}

// SetRpoTarget changes the mount's bounded RPO live (Mount.SetRpoTarget).
func (c *Client) SetRpoTarget(ctx context.Context, id string, gen int, targetS int64) (int64, error) {
	var out struct {
		RpoTargetS int64 `json:"rpoTargetS"`
	}
	err := c.do(ctx, http.MethodPost, "mounts/"+id+"/rpo", genReq{Gen: gen, RpoTargetS: &targetS}, &out)
	return out.RpoTargetS, err
}

// SetFormat moves the mount to a format live (Mount.SetFormat).
func (c *Client) SetFormat(ctx context.Context, id string, gen int, format int) (int, error) {
	var out struct {
		Format int `json:"format"`
	}
	err := c.do(ctx, http.MethodPost, "mounts/"+id+"/format", genReq{Gen: gen, Format: format}, &out)
	return out.Format, err
}

// Hold keeps the mount's commits from starting for d (0 releases).
func (c *Client) Hold(ctx context.Context, id string, gen int, d time.Duration) error {
	return c.HoldAs(ctx, id, gen, "", d)
}

// HoldAs is Hold on behalf of holder: releasing it ends that holder's hold
// only, and commits wait while any hold lasts.
func (c *Client) HoldAs(ctx context.Context, id string, gen int, holder string, d time.Duration) error {
	return c.do(ctx, http.MethodPost, "mounts/"+id+"/hold", genReq{Gen: gen, HoldMs: d.Milliseconds(), Holder: holder}, nil)
}

// ReleaseHolds ends every holder's hold on the mount (Mount.ReleaseHolds).
func (c *Client) ReleaseHolds(ctx context.Context, id string, gen int) error {
	return c.do(ctx, http.MethodPost, "mounts/"+id+"/hold", genReq{Gen: gen, ReleaseAll: true}, nil)
}

// Adopt records files a drive-mode sync copied into the guest from head. A
// big tree's records go in batches: one request carrying thousands of them
// passed the daemon's body limit, arrived cut short, and failed every sync
// of that tree.
func (c *Client) Adopt(ctx context.Context, id string, gen int, entries []AdoptEntry) error {
	return c.adoptBatches(ctx, id, gen, entries, false)
}

// Placed reports adopted copies now in place in the guest (their renames
// reported back), with the records Adopt sent for them.
func (c *Client) Placed(ctx context.Context, id string, gen int, entries []AdoptEntry) error {
	return c.adoptBatches(ctx, id, gen, entries, true)
}

func (c *Client) adoptBatches(ctx context.Context, id string, gen int, entries []AdoptEntry, placed bool) error {
	for len(entries) > 0 {
		n, size := 0, 0
		for n < len(entries) && (n == 0 || size+len(entries[n].Path) < adoptBatchBytes) {
			size += len(entries[n].Path) + 160
			n++
		}
		req, op := genReq{Gen: gen, Adopt: entries[:n]}, "adopt"
		if placed {
			req, op = genReq{Gen: gen, Placed: entries[:n]}, "placed"
		}
		if err := c.do(ctx, http.MethodPost, "mounts/"+id+"/"+op, req, nil); err != nil {
			return err
		}
		entries = entries[n:]
	}
	return nil
}

// FromHead names blocks of head a sync is about to copy into the guest
// (Mount.FromHead), in batches under the daemon's body limit.
func (c *Client) FromHead(ctx context.Context, id string, gen int, shas []string) error {
	for len(shas) > 0 {
		n := min(len(shas), adoptBatchBytes/68)
		if err := c.do(ctx, http.MethodPost, "mounts/"+id+"/fromhead", genReq{Gen: gen, FromHead: shas[:n]}, nil); err != nil {
			return err
		}
		shas = shas[n:]
	}
	return nil
}

// adoptBatchBytes bounds one adopt request (the daemon reads up to
// maxRequestBytes).
const adoptBatchBytes = 256 << 10

// Thaw ends a pause freeze.
func (c *Client) Thaw(ctx context.Context, id string, gen int) error {
	return c.do(ctx, http.MethodPost, "mounts/"+id+"/thaw", genReq{Gen: gen}, nil)
}

// Wedge fences a mount whose state lock stays held: its I/O fails from here
// on (Mount.Wedge). A daemon that predates the call answers ErrNotFound.
func (c *Client) Wedge(ctx context.Context, id string, gen int, why string) error {
	return c.do(ctx, http.MethodPost, "mounts/"+id+"/wedge", genReq{Gen: gen, Reason: why}, nil)
}

// ThawStopped ends a pause freeze without calling the guest: its VM is down.
func (c *Client) ThawStopped(ctx context.Context, id string, gen int) error {
	return c.do(ctx, http.MethodPost, "mounts/"+id+"/thaw", genReq{Gen: gen, NoGuest: true}, nil)
}

// Flush commits every frozen epoch.
func (c *Client) Flush(ctx context.Context, id string, gen int) (CommitResult, error) {
	var res CommitResult
	err := c.do(ctx, http.MethodPost, "mounts/"+id+"/flush", genReq{Gen: gen}, &res)
	return res, err
}

// FlushBehind is Flush for a stop that may be answered once the last epoch
// is durable on L1 and the L2, before its head CAS (res.Landing). A daemon
// from before it ignores the field and answers as Flush.
func (c *Client) FlushBehind(ctx context.Context, id string, gen int) (CommitResult, error) {
	var res CommitResult
	err := c.do(ctx, http.MethodPost, "mounts/"+id+"/flush", genReq{Gen: gen, AckBehind: true}, &res)
	return res, err
}

// Close stops a mount's device. It reports whether nothing was left unflushed.
func (c *Client) Close(ctx context.Context, id string, gen int, discard, orphan bool) (bool, error) {
	return c.close(ctx, genReq{Gen: gen, Discard: discard, Orphan: orphan}, id)
}

// CloseStopped is Close for a mount whose VM is already down: a pause freeze
// still held is released without calling the guest.
func (c *Client) CloseStopped(ctx context.Context, id string, gen int, orphan bool) (bool, error) {
	return c.close(ctx, genReq{Gen: gen, Orphan: orphan, NoGuest: true}, id)
}

// CloseStoppedForResume is CloseStopped after a stop that saved the guest's
// memory: a read-only view keeps its overlay for the resume on this host.
func (c *Client) CloseStoppedForResume(ctx context.Context, id string, gen int) (bool, error) {
	return c.close(ctx, genReq{Gen: gen, NoGuest: true, KeepView: true}, id)
}

// SetMounted records the commit a read-only view now shows.
func (c *Client) SetMounted(ctx context.Context, id string, gen int, ref CommitRef) error {
	return c.do(ctx, http.MethodPost, "mounts/"+id+"/mounted", genReq{Gen: gen, Ref: &ref}, nil)
}

// AddToward records the commit a read-only view's catch-up is about to
// write (see MountInfo.Toward).
func (c *Client) AddToward(ctx context.Context, id string, gen int, ref CommitRef) error {
	return c.do(ctx, http.MethodPost, "mounts/"+id+"/mounted", genReq{Gen: gen, Ref: &ref, Toward: true}, nil)
}

func (c *Client) close(ctx context.Context, req genReq, id string) (bool, error) {
	r, err := c.closeFull(ctx, req, id)
	return r.Flushed, err
}

// CloseResult is a close's answer. Dropped is the warning of a close that
// dropped changes no commit could save, and Code says why (VolumeDeletedCode).
// DirtyBytes is what a close that is not flushed still holds, frozen epochs
// included: the unflushed report carries it.
type CloseResult struct {
	Flushed    bool   `json:"flushed"`
	Dropped    string `json:"dropped,omitempty"`
	Code       string `json:"code,omitempty"`
	DirtyBytes int64  `json:"dirtyBytes,omitempty"`
}

// DroppedReport is the mount report of a close that dropped its changes. A
// mount of a deleted volume ends as failed (it is never remounted); one
// without a code (a daemon from before it) reports unmounted as before.
func (r CloseResult) DroppedReport(gen int) MountReport {
	if r.Code == VolumeDeletedCode {
		return MountReport{State: "failed", Generation: gen, Code: r.Code, Error: r.Dropped}
	}
	return MountReport{State: "unmounted", Generation: gen, Code: TreeTooLargeCode, Error: r.Dropped}
}

// CloseFull is Close or, with noGuest, CloseStopped, with the full answer.
func (c *Client) CloseFull(ctx context.Context, id string, gen int, discard, orphan, noGuest bool) (CloseResult, error) {
	return c.closeFull(ctx, genReq{Gen: gen, Discard: discard, Orphan: orphan, NoGuest: noGuest}, id)
}

func (c *Client) closeFull(ctx context.Context, req genReq, id string) (CloseResult, error) {
	var out CloseResult
	err := c.do(ctx, http.MethodPost, "mounts/"+id+"/close", req, &out)
	return out, err
}

// Stats is the daemon's overview.
type Stats struct {
	L1Bytes       int64       `json:"l1Bytes"`
	L1MaxBytes    int64       `json:"l1MaxBytes"`
	L1PinnedBytes int64       `json:"l1PinnedBytes"`
	OverlayBytes  int64       `json:"overlayBytes"`
	Mounts        []MountInfo `json:"mounts"`
}

// Stats reports the L1 size and every mount.
func (c *Client) Stats(ctx context.Context) (Stats, error) {
	var s Stats
	err := c.do(ctx, http.MethodGet, "stats", nil, &s)
	return s, err
}

// SetS3Share sets the fraction (0 to 1] of its S3 request budget the daemon
// may use; 1 restores it.
func (c *Client) SetS3Share(ctx context.Context, fraction float64) error {
	return c.do(ctx, http.MethodPost, "s3share", map[string]any{"fraction": fraction}, nil)
}

// Block reads a block the daemon holds in L1 or can read from the L2 (the
// caller verifies it).
func (c *Client) Block(ctx context.Context, org, sha string) ([]byte, error) {
	q := url.Values{"org": {org}, "sha": {sha}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://vold/v1/block?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("vold block %s: status %d", sha, resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, BlockSize+1))
}

// FlushL2 copies fast-acked blocks from the L2 to S3 (volume.flush_l2).
func (c *Client) FlushL2(ctx context.Context, orgID, l2Node string, blocks []string) (FlushL2Result, error) {
	var out FlushL2Result
	err := c.do(ctx, http.MethodPost, "l2/flush", map[string]any{"orgId": orgID, "l2Node": l2Node, "blocks": blocks}, &out)
	return out, err
}

// Land lands another host's stop commit from its landing record (volume.land).
func (c *Client) Land(ctx context.Context, r LandReq) (CommitResp, error) {
	var out CommitResp
	err := c.do(ctx, http.MethodPost, "land", r, &out)
	return out, err
}

// EvictL1 shrinks the block cache to target bytes.
func (c *Client) EvictL1(ctx context.Context, target int64) (int64, error) {
	var out struct {
		Freed int64 `json:"freed"`
	}
	err := c.do(ctx, http.MethodPost, "l1/evict", map[string]any{"target": target}, &out)
	return out.Freed, err
}

// Replicas lists the node replicas the daemon holds. A daemon without them
// answers with code replica_unsupported.
func (c *Client) Replicas(ctx context.Context) ([]ReplicaInfo, error) {
	var out []ReplicaInfo
	err := c.do(ctx, http.MethodGet, "replicas", nil, &out)
	return out, err
}

// OpenReplica opens a node replica (Daemon.OpenReplica).
func (c *Client) OpenReplica(ctx context.Context, spec ReplicaSpec) (ReplicaInfo, error) {
	var out ReplicaInfo
	err := c.do(ctx, http.MethodPost, "replicas/open", spec, &out)
	return out, err
}

// CloseReplica closes a node replica (Daemon.CloseReplica).
func (c *Client) CloseReplica(ctx context.Context, req ReplicaCloseReq) (ReplicaCloseResult, error) {
	var out ReplicaCloseResult
	err := c.do(ctx, http.MethodPost, "replicas/close", req, &out)
	return out, err
}

// IndexCommit queues the late index of a commit that has none (Daemon.IndexCommit).
func (c *Client) IndexCommit(ctx context.Context, req IndexCommitReq) (int, error) {
	var out struct {
		Queued int `json:"queued"`
	}
	err := c.do(ctx, http.MethodPost, "index", req, &out)
	return out.Queued, err
}

// Prewarm pulls a commit's blocks into the host's L1 (Daemon.Prewarm).
func (c *Client) Prewarm(ctx context.Context, req PrewarmReq) (PrewarmResult, error) {
	var out PrewarmResult
	err := c.do(ctx, http.MethodPost, "prewarm", req, &out)
	return out, err
}

// isDialFailure reports whether err is a failure to connect to the daemon's
// socket (absent, or nobody listening), as opposed to one mid-request.
func isDialFailure(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "dial"
}
