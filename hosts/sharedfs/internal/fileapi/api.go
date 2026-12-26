// Package fileapi is the shared volumes' file API for the control plane:
// list, stat and read a volume's files (as of a read point), and write,
// create folders, move and remove them, over authenticated HTTP, without
// FUSE. It runs next to metad (`sharedfs metad -files ADDR`) and talks to it
// as any client does.
//
// Reads use short read-only time-travel sessions at a stamp, so a sync or a
// dashboard listing sees one consistent state. Writes go through one
// client2 per volume (write.go): metad records them and streams them to
// every live mount, as a write from another mount.
//
//	GET    /v1/volumes/{vol}/head                       {"stamp": "…" | null}
//	GET    /v1/volumes/{vol}/list?path&at&recursive&max&limit&cursor   (recursive paging: walk.go)
//	GET    /v1/volumes/{vol}/stat?path&at
//	GET    /v1/volumes/{vol}/read?path&at&off&len      the bytes
//	PUT    /v1/volumes/{vol}/file?path&if&mtime_ms&mode&mkdirs   body = bytes
//	POST   /v1/volumes/{vol}/mkdir?path&mode&mtime_ms
//	POST   /v1/volumes/{vol}/symlink?path&target&mtime_ms   (replaces a link there)
//	POST   /v1/volumes/{vol}/move?src&dst&overwrite
//	DELETE /v1/volumes/{vol}/file?path&recursive
//	POST   /v1/volumes/{vol}/attr?path&mode&mtime_ms   chmod / set the mtime of an entry
//	GET    /v1/volumes/{vol}/usage, PUT …/quota, POST /v1/usage (usage.go)
//	POST   /v1/volumes/{vol}/drop?wait                 delete its metadata (drop.go)
//
// Every request carries "X-Sfs-Access: <credential>", a short-lived
// control-plane credential for its volume (package access; read/write for a
// change), or, while metad's -allow has no "cred", the bearer token
// "Authorization: Bearer <token>". Errors are JSON {"code", "error"} with
// the HTTP status the control plane passes on.
package fileapi

import (
	"context"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type Config struct {
	Metad     string // metad ops addr (host:7600)
	MetadHTTP string // metad chunk HTTP addr (host:7601)
	Token     string // bearer token (and the shared secret of Keys)
	Cache     string // dir for the writers' data caches
	Idle      time.Duration
	// Keys (metad's): a request may carry X-Sfs-Access, a credential of
	// host "control-plane" for its volume (read/write for a change), instead
	// of the bearer; the API also signs its own sessions to metad with them.
	// RequireCred (metad -allow "cred"): the bearer alone is refused.
	Keys        *access.Keyring
	RequireCred bool
	// TLS: set when metad runs TLS (sfstls), pins of metad's own
	// certificate: every session, writer and HTTP call to Metad / MetadHTTP
	// is TLS, so a metad that requires it serves this API too. nil =
	// plaintext.
	TLS *sfstls.Pins
}

// CPHost is the host id of the control plane's file API credentials.
const CPHost = "control-plane"

// credTTL: the lifetime of the credentials this API signs for its own
// sessions to metad (a writer refreshes in band well before).
const credTTL = 10 * time.Minute

// ForkHeader carries a fork's credential (access.Claims.Fork: host
// "control-plane", the source read, the new volume written). Its own header,
// not X-Sfs-Access: a file API that predates fork credentials ignores it
// and checks the one-volume credential next to it, as before.
const ForkHeader = "X-Sfs-Fork-Access"

// mint signs a credential for one of this API's own metad sessions ("" when
// metad checks none).
func (a *API) mint(cid, vol, mode string) string {
	if a.cfg.Keys == nil {
		return ""
	}
	return a.cfg.Keys.Mint(cid, vol, mode, credTTL)
}

// mintFork signs a fork credential (src read, dst written) for one of this
// API's own metad sessions ("" when metad checks none).
func (a *API) mintFork(cid, src, dst string) string {
	if a.cfg.Keys == nil {
		return ""
	}
	return a.cfg.Keys.MintFork(cid, src, dst, credTTL)
}

type API struct {
	cfg      Config
	httpBase string
	hc       *http.Client
	w        writers
	ahead    chan struct{} // chunks held by read-ahead (readahead.go)
	quit     chan struct{}
}

func New(cfg Config) (*API, error) {
	if len(cfg.Token) < 16 {
		return nil, errors.New("fileapi: a token of at least 16 characters is required")
	}
	if cfg.Cache == "" {
		return nil, errors.New("fileapi: a cache dir is required")
	}
	if cfg.Idle <= 0 {
		cfg.Idle = 2 * time.Minute
	}
	base := sfstls.HTTPBase(cfg.MetadHTTP, cfg.TLS != nil)
	d := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	// one metad: keep what read-ahead uses open between chunks
	tr := &http.Transport{DialContext: d.DialContext, MaxIdleConns: aheadMax, MaxIdleConnsPerHost: aheadMax, IdleConnTimeout: 90 * time.Second}
	if cfg.TLS != nil {
		tr.DialTLSContext = cfg.TLS.DialTLS(d.DialContext, 0)
	}
	hc := &http.Client{Transport: tr, Timeout: 120 * time.Second}
	a := &API{cfg: cfg, httpBase: strings.TrimRight(base, "/"), hc: hc, ahead: make(chan struct{}, aheadMax), quit: make(chan struct{})}
	go func() {
		t := time.NewTicker(cfg.Idle / 4)
		defer t.Stop()
		for {
			select {
			case <-a.quit:
				return
			case <-t.C:
				a.reap(cfg.Idle)
			}
		}
	}()
	return a, nil
}

func (a *API) Close() {
	select {
	case <-a.quit:
	default:
		close(a.quit)
	}
	a.closeWriters()
}

// Serve runs the API on ln until it is closed.
func (a *API) Serve(ln net.Listener) error {
	srv := &http.Server{Handler: a.Handler(), ReadHeaderTimeout: 30 * time.Second}
	return srv.Serve(ln)
}

type apiError struct {
	status    int
	code, msg string
	extra     map[string]any
}

func (e *apiError) Error() string { return e.msg }

// busyWait: how long a request waits for a session of its volume (a read
// session's hello, the writer's open) before it answers volume_busy. The
// knob of metad's own shedding of shared ops that cannot start
// (SFS_SHARED_WAIT_MS): a backed-up volume answers fast and retryable, and
// its requests stop piling up here.
var busyWait = func() time.Duration {
	if ms, err := strconv.Atoi(os.Getenv("SFS_SHARED_WAIT_MS")); err == nil && ms > 0 {
		return time.Duration(ms) * time.Millisecond
	}
	return 3 * time.Second
}()

// errBusy: the volume's session could not be had within busyWait.
var errBusy = errors.New("the volume is busy")

// busyRetryS: the retry_after (seconds) of a volume_busy answer.
const busyRetryS = 2

func busyError(msg string) *apiError {
	return aerr(503, "volume_busy", msg, map[string]any{"retryable": true, "retry_after": busyRetryS})
}

func aerr(status int, code, msg string, extra ...map[string]any) *apiError {
	e := &apiError{status: status, code: code, msg: msg}
	if len(extra) > 0 {
		e.extra = extra[0]
	}
	return e
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, err error) {
	var ae *apiError
	var rp *readPointError
	switch {
	case errors.As(err, &ae):
	case errors.Is(err, errBusy):
		ae = busyError("the volume is busy; retry shortly")
	case errors.Is(err, errWritersFull):
		ae = aerr(409, "sharedfs_writers_full", "the volume has as many writers as it takes; retry after one ends")
	case errors.As(err, &rp):
		ae = aerr(409, "read_point_gone", "the volume cannot be read as of that point: "+rp.msg)
	case errnoOf(err) != 0:
		switch errnoOf(err) {
		case wire2.ENOENT:
			ae = aerr(404, "path_not_found", "path not found")
		case wire2.ENOTDIR:
			ae = aerr(409, "not_a_directory", "a parent is not a folder")
		case wire2.ESTALE:
			ae = aerr(409, "read_point_gone", "that version of the volume was collected")
		case wire2.EBUSY:
			ae = busyError("the volume is busy; retry shortly")
		default:
			ae = aerr(502, "unavailable", err.Error())
		}
	default:
		log.Printf("fileapi: %v", err)
		ae = aerr(503, "unavailable", "the shared volume service could not complete the request")
	}
	body := map[string]any{"code": ae.code, "error": ae.msg}
	for k, v := range ae.extra {
		body[k] = v
	}
	if s, ok := ae.extra["retry_after"].(int); ok {
		w.Header().Set("Retry-After", strconv.Itoa(s))
	}
	writeJSON(w, ae.status, body)
}

// authAny: the bearer token only, for a route without a volume in its path
// (the control plane's batch usage call).
func (a *API) authAny(h http.HandlerFunc) http.HandlerFunc {
	var wants [][]byte
	for _, t := range strings.Split(a.cfg.Token, ",") {
		if t = strings.TrimSpace(t); t != "" {
			wants = append(wants, []byte("Bearer "+t))
		}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		got := []byte(r.Header.Get("Authorization"))
		for _, want := range wants {
			if subtle.ConstantTimeCompare(got, want) == 1 {
				h(w, r)
				return
			}
		}
		writeJSON(w, 401, map[string]string{"code": "unauthorized", "error": "a valid bearer token is required"})
	}
}

// auth admits a request that carries a control-plane credential for its
// volume (read/write for a change: write), or, unless RequireCred, the
// bearer token.
func (a *API) auth(h http.HandlerFunc, write bool) http.HandlerFunc {
	var wants [][]byte
	for _, t := range strings.Split(a.cfg.Token, ",") {
		if t = strings.TrimSpace(t); t != "" {
			wants = append(wants, []byte("Bearer "+t))
		}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		vol := r.PathValue("vol")
		if !validVol(vol) {
			writeJSON(w, 400, map[string]string{"code": "bad_request", "error": "bad volume name"})
			return
		}
		if tok := r.Header.Get("X-Sfs-Access"); tok != "" && a.cfg.Keys != nil {
			cl, err := a.cfg.Keys.Verify(tok, time.Now())
			switch {
			case err != nil:
				writeJSON(w, 401, map[string]string{"code": "unauthorized", "error": "the access credential is " + strings.TrimPrefix(err.Error(), "credential ")})
				return
			case cl.Host != CPHost || cl.Vol != vol || cl.Fork():
				writeJSON(w, 403, map[string]string{"code": "forbidden", "error": "the access credential does not cover this volume"})
				return
			case write && cl.ReadOnly():
				writeJSON(w, 403, map[string]string{"code": "forbidden", "error": "the access credential is read-only"})
				return
			case cl.Org != "" && r.URL.Query().Get("org") != "" && r.URL.Query().Get("org") != cl.Org:
				writeJSON(w, 403, map[string]string{"code": "forbidden", "error": "the access credential does not cover this org"})
				return
			}
			h(w, r)
			return
		}
		got := []byte(r.Header.Get("Authorization"))
		ok := false
		for _, want := range wants {
			if subtle.ConstantTimeCompare(got, want) == 1 {
				ok = true
			}
		}
		if !ok || a.cfg.RequireCred {
			writeJSON(w, 401, map[string]string{"code": "unauthorized", "error": "a valid access credential is required"})
			return
		}
		h(w, r)
	}
}

// authFork admits a fork of {vol} into ?child: a fork credential (ForkHeader)
// of the control plane that reads vol and writes child. Without one, unless
// RequireCred, what auth admits for a change of vol (the bearer, or a
// one-volume credential: a control plane that predates fork credentials).
func (a *API) authFork(h http.HandlerFunc) http.HandlerFunc {
	legacy := a.auth(h, true)
	return func(w http.ResponseWriter, r *http.Request) {
		tok := r.Header.Get(ForkHeader)
		if tok == "" || a.cfg.Keys == nil {
			if a.cfg.RequireCred {
				writeJSON(w, 401, map[string]string{"code": "unauthorized", "error": "a fork needs an access credential for both volumes"})
				return
			}
			legacy(w, r)
			return
		}
		vol, child := r.PathValue("vol"), r.URL.Query().Get("child")
		if !validVol(vol) {
			writeJSON(w, 400, map[string]string{"code": "bad_request", "error": "bad volume name"})
			return
		}
		cl, err := a.cfg.Keys.Verify(tok, time.Now())
		switch {
		case err != nil:
			writeJSON(w, 401, map[string]string{"code": "unauthorized", "error": "the fork credential is " + strings.TrimPrefix(err.Error(), "credential ")})
			return
		case cl.Host != CPHost || !cl.Fork() || cl.Src != vol || cl.Vol != child:
			writeJSON(w, 403, map[string]string{"code": "forbidden", "error": "the fork credential does not cover these volumes"})
			return
		}
		h(w, r)
	}
}

func validVol(n string) bool {
	if n == "" || len(n) > 128 {
		return false
	}
	for _, r := range n {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.') {
			return false
		}
	}
	return true
}

func validStamp(s string) bool {
	if len(s) != 20 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/volumes/{vol}/head", a.auth(a.hHead, false))
	mux.HandleFunc("GET /v1/volumes/{vol}/list", a.auth(a.hList, false))
	mux.HandleFunc("GET /v1/volumes/{vol}/stat", a.auth(a.hStat, false))
	mux.HandleFunc("GET /v1/volumes/{vol}/read", a.auth(a.hRead, false))
	mux.HandleFunc("PUT /v1/volumes/{vol}/file", a.auth(a.hPut, true))
	mux.HandleFunc("POST /v1/volumes/{vol}/mkdir", a.auth(a.hMkdir, true))
	mux.HandleFunc("POST /v1/volumes/{vol}/move", a.auth(a.hMove, true))
	mux.HandleFunc("POST /v1/volumes/{vol}/symlink", a.auth(a.hSymlink, true))
	mux.HandleFunc("DELETE /v1/volumes/{vol}/file-if", a.auth(a.hRemove, true))
	mux.HandleFunc("DELETE /v1/volumes/{vol}/file", a.auth(a.hRemove, true))
	mux.HandleFunc("POST /v1/volumes/{vol}/attr", a.auth(a.hSetattr, true))
	mux.HandleFunc("GET /v1/volumes/{vol}/usage", a.auth(a.hUsage, false))
	mux.HandleFunc("PUT /v1/volumes/{vol}/quota", a.auth(a.hQuota, true))
	mux.HandleFunc("POST /v1/usage", a.authAny(a.hUsageBatch))
	mux.HandleFunc("POST /v1/volumes/{vol}/drop", a.auth(a.hDrop, true))
	a.format2Routes(mux) // reach, adopt (format2.go)
	a.historyRoutes(mux)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]bool{"ok": true}) })
	return mux
}

// head: the volume's current stamp, "" when metad has no such volume yet.
func (a *API) head(vol string) (string, error) {
	s, err := a.dial(vol, "")
	if errors.Is(err, errNoVolume) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	s.close()
	return s.head, nil
}

// headAfterWrite: the volume's head after a write just made through its
// writer, taken from the writer (Client.Head: at least the write's own
// commit) rather than from a new metad session per reply. Any writer open
// now either made the write or opened after it was committed (its hello
// head is past it). Without one, metad is asked.
func (a *API) headAfterWrite(vol string) string {
	a.w.mu.Lock()
	var c *client2.Client
	if w := a.w.vols[vol]; w != nil {
		c = w.c
	}
	a.w.mu.Unlock()
	if c != nil {
		if gone, _ := c.Gone(); !gone {
			if h := c.Head(); h != "" {
				return h
			}
		}
	}
	h, _ := a.head(vol)
	return h
}

// at opens a session as of the request's `at` (a stamp), or as of the head
// now. nil, "" when the volume does not exist yet (and no `at` was named).
func (a *API) at(r *http.Request) (*sess, error) {
	vol := r.PathValue("vol")
	at := r.URL.Query().Get("at")
	if at != "" && !validStamp(at) {
		return nil, aerr(400, "bad_request", "at must be a stamp (20 hex digits)")
	}
	if at == "" {
		h, err := a.head(vol)
		if err != nil || h == "" {
			return nil, err
		}
		at = h
	}
	s, err := a.dial(vol, at)
	if errors.Is(err, errNoVolume) {
		return nil, nil
	}
	return s, err
}

func (a *API) hHead(w http.ResponseWriter, r *http.Request) {
	h, err := a.head(r.PathValue("vol"))
	if err != nil {
		fail(w, err)
		return
	}
	if h == "" {
		writeJSON(w, 200, map[string]any{"stamp": nil})
		return
	}
	writeJSON(w, 200, map[string]any{"stamp": h})
}

func qInt(r *http.Request, k string, def, lo, hi int64) int64 {
	v, err := strconv.ParseInt(r.URL.Query().Get(k), 10, 64)
	if err != nil {
		return def
	}
	return max(lo, min(hi, v))
}

func qBool(r *http.Request, k string) bool {
	switch r.URL.Query().Get(k) {
	case "1", "true", "yes":
		return true
	}
	return false
}

func (a *API) hList(w http.ResponseWriter, r *http.Request) {
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	s, err := a.at(r)
	if err != nil {
		fail(w, err)
		return
	}
	if s == nil { // never written: an empty root
		if len(parts) > 0 {
			fail(w, aerr(404, "path_not_found", "path not found"))
			return
		}
		writeJSON(w, 200, map[string]any{"stamp": nil, "entries": []Entry{}, "next_cursor": nil})
		return
	}
	defer s.close()
	dir, err := s.resolve(parts)
	if err != nil {
		fail(w, err)
		return
	}
	if dir.Type != "d" {
		fail(w, aerr(409, "not_a_directory", joinPath(parts)+" is not a folder"))
		return
	}
	prefix := strings.TrimSuffix(joinPath(parts), "/")
	out := []Entry{}
	if qBool(r, "recursive") {
		// limit: one page of a resumable walk (walk.go); without it, the
		// whole tree or 413 past max (the control plane's own walks).
		wk := &walker{s: s, conversion: qBool(r, "conversion")}
		var after []string
		if r.URL.Query().Has("limit") {
			wk.limit = int(qInt(r, "limit", 1000, 1, 10_000))
			if after, err = parseWalkCursor(r.URL.Query().Get("cursor")); err != nil {
				fail(w, err)
				return
			}
		} else {
			wk.limit, wk.refuse = int(qInt(r, "max", 50_000, 1, 1_000_000)), true
		}
		if err := wk.walk(dir.Ino, prefix, after); err != nil {
			fail(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"stamp": s.head, "entries": wk.out, "next_cursor": wk.next()})
		return
	}
	limit := int(qInt(r, "limit", 1000, 1, 10_000))
	cursor := r.URL.Query().Get("cursor")
	var next any
	for len(out) < limit {
		ds, ins, nx, err := s.readdir(dir.Ino, cursor, limit-len(out))
		if err != nil {
			fail(w, err)
			return
		}
		for i, d := range ds {
			if hidden(d.Name) || ins[i] == nil {
				continue
			}
			out = append(out, entryOf(prefix+"/"+d.Name, ins[i]))
		}
		if nx == "" {
			next = nil
			break
		}
		cursor, next = nx, nx
	}
	writeJSON(w, 200, map[string]any{"stamp": s.head, "entries": out, "next_cursor": next})
}

func (a *API) hStat(w http.ResponseWriter, r *http.Request) {
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	s, err := a.at(r)
	if err != nil {
		fail(w, err)
		return
	}
	if s == nil {
		if len(parts) > 0 {
			fail(w, aerr(404, "path_not_found", "path not found"))
			return
		}
		writeJSON(w, 200, map[string]any{"stamp": nil, "entry": Entry{Path: "/", Type: "dir", Fp: "1.0", Ino: 1}})
		return
	}
	defer s.close()
	in, err := s.resolve(parts)
	if err != nil {
		fail(w, err)
		return
	}
	out := map[string]any{"stamp": s.head, "entry": entryOf(joinPath(parts), in)}
	// A conversion at a pinned stamp can plan a block upload by the
	// existing raw SHA-256 names. Leave inline files, very large manifests
	// and unpinned reads on the streaming path.
	if r.URL.Query().Get("blocks") == "1" && r.URL.Query().Get("at") != "" &&
		in.Type == "f" && in.NChunks > 0 && in.NChunks <= 128*1024 {
		blocks, err := s.chunkList(in)
		if err != nil {
			fail(w, err)
			return
		}
		out["blocks"] = blocks
		out["block_size"] = wire2.ChunkSize
	}
	writeJSON(w, 200, out)
}

func (a *API) hRead(w http.ResponseWriter, r *http.Request) {
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	s, err := a.at(r)
	if err != nil {
		fail(w, err)
		return
	}
	if s == nil {
		fail(w, aerr(404, "path_not_found", "path not found"))
		return
	}
	defer s.close()
	in, err := s.resolve(parts)
	if err != nil {
		fail(w, err)
		return
	}
	if in.Type == "d" {
		fail(w, aerr(409, "is_a_directory", joinPath(parts)+" is a folder"))
		return
	}
	if in.Type == "l" {
		fail(w, aerr(409, "is_a_symlink", joinPath(parts)+" is a symbolic link to "+in.Target))
		return
	}
	off := qInt(r, "off", 0, 0, 1<<62)
	n := qInt(r, "len", in.Size, 0, 1<<62)
	if off > in.Size {
		fail(w, aerr(416, "range_not_satisfiable", "the range starts past the end of the file", map[string]any{"size": in.Size}))
		return
	}
	n = min(n, in.Size-off)
	e := entryOf(joinPath(parts), in)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(n, 10))
	w.Header().Set("X-Sfs-Size", strconv.FormatInt(in.Size, 10))
	w.Header().Set("X-Sfs-Stamp", s.head)
	w.Header().Set("X-Sfs-Fp", e.Fp)
	w.Header().Set("X-Sfs-Mtime", strconv.FormatInt(e.Mtime, 10))
	w.WriteHeader(200)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	sw := stallWriter(w, joinPath(parts))
	defer sw.done()
	if err := a.copyRange(ctx, s, in, off, n, sw); err != nil {
		// the status is sent: cutting the connection short is the only signal
		log.Printf("fileapi: read %s%s: %v", r.PathValue("vol"), joinPath(parts), err)
		panic(http.ErrAbortHandler)
	}
}

func (a *API) hPut(w http.ResponseWriter, r *http.Request) {
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	o := putOpts{If: r.URL.Query().Get("if"), Mkdirs: qBool(r, "mkdirs"), Size: r.ContentLength}
	if o.If != "" && o.If != "absent" && o.If != "*" && !validFp(o.If) {
		fail(w, aerr(400, "bad_request", `if must be "absent", "*" (exists) or a fingerprint`))
		return
	}
	o.ModeSet = r.URL.Query().Get("mode") != ""
	if o.MtimeMs, o.Mode, err = attrQuery(r); err != nil {
		fail(w, err)
		return
	}
	e, err := a.put(r.PathValue("vol"), parts, r.Body, o)
	if err != nil {
		fail(w, err)
		return
	}
	a.answer(w, r, 201, e)
}

// answer replies with an entry and the volume's head after the change.
func (a *API) answer(w http.ResponseWriter, r *http.Request, status int, e any) {
	h := a.headAfterWrite(r.PathValue("vol"))
	out := map[string]any{"entry": e, "stamp": nil}
	if h != "" {
		out["stamp"] = h
	}
	writeJSON(w, status, out)
}

func validFp(s string) bool {
	i := strings.IndexByte(s, '.')
	if i <= 0 {
		return false
	}
	_, e1 := strconv.ParseUint(s[:i], 10, 64)
	_, e2 := strconv.ParseUint(s[i+1:], 10, 64)
	return e1 == nil && e2 == nil
}

func (a *API) hMkdir(w http.ResponseWriter, r *http.Request) {
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	var o dirAttrs
	o.ModeSet = r.URL.Query().Get("mode") != ""
	if o.MtimeMs, o.Mode, err = attrQuery(r); err != nil {
		fail(w, err)
		return
	}
	e, err := a.mkdir(r.PathValue("vol"), parts, o)
	if err != nil {
		fail(w, err)
		return
	}
	a.answer(w, r, 201, e)
}

func (a *API) hSymlink(w http.ResponseWriter, r *http.Request) {
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	mtime, _, err := attrQuery(r)
	if err != nil {
		fail(w, err)
		return
	}
	e, err := a.symlink(r.PathValue("vol"), parts, r.URL.Query().Get("target"), mtime)
	if err != nil {
		fail(w, err)
		return
	}
	a.answer(w, r, 201, e)
}

// hSetattr: POST /v1/volumes/{vol}/attr?path&mode&mtime_ms sets an
// existing entry's permission bits and/or modification time.
func (a *API) hSetattr(w http.ResponseWriter, r *http.Request) {
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	mtime, mode, err := attrQuery(r)
	if err != nil {
		fail(w, err)
		return
	}
	e, err := a.setattr(r.PathValue("vol"), parts, mode, mtime)
	if err != nil {
		fail(w, err)
		return
	}
	a.answer(w, r, 200, e)
}

// attrQuery reads the optional mtime_ms (unix ms) and mode (octal permission bits).
func attrQuery(r *http.Request) (mtimeMs int64, mode uint32, err error) {
	if v := r.URL.Query().Get("mtime_ms"); v != "" {
		if mtimeMs, err = strconv.ParseInt(v, 10, 64); err != nil || mtimeMs <= 0 {
			return 0, 0, aerr(400, "bad_request", "mtime_ms must be a positive integer")
		}
	}
	if v := r.URL.Query().Get("mode"); v != "" {
		m, err := strconv.ParseUint(v, 8, 32)
		if err != nil || m > 0o7777 {
			return 0, 0, aerr(400, "bad_request", "mode must be octal permission bits")
		}
		// Strip SUID/SGID bits so API writes cannot plant privileged binaries.
		mode = uint32(m) & 0o1777
	}
	return mtimeMs, mode, nil
}

func (a *API) hMove(w http.ResponseWriter, r *http.Request) {
	src, err := split(r.URL.Query().Get("src"))
	if err != nil {
		fail(w, err)
		return
	}
	dst, err := split(r.URL.Query().Get("dst"))
	if err != nil {
		fail(w, err)
		return
	}
	e, err := a.move(r.PathValue("vol"), src, dst, qBool(r, "overwrite"))
	if err != nil {
		fail(w, err)
		return
	}
	a.answer(w, r, 200, e)
}

func (a *API) hRemove(w http.ResponseWriter, r *http.Request) {
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	expected := r.URL.Query().Get("expected")
	if r.URL.Path == "/v1/volumes/"+r.PathValue("vol")+"/file-if" && expected == "" {
		fail(w, aerr(400, "bad_request", "missing file version"))
		return
	}
	if err := a.remove(r.PathValue("vol"), parts, qBool(r, "recursive"), expected); err != nil {
		fail(w, err)
		return
	}
	a.answer(w, r, 200, nil)
}
