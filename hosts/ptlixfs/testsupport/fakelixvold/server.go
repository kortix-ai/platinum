// Package fakelixvold is an in-memory stand-in for the lixvold daemon.
//
// It exists so ptlixfs can be built, mounted and exercised without the real
// Node daemon and without a Lix repository. It deliberately reproduces the
// SHAPE of the protocol and the LIMITS of the Lix model -- whole-file content
// only, no partial write, no append, an atomic move, an explicit
// `lix_unsupported_operation` envelope -- but it is NOT Lix. Anything proven
// against this server is proven about ptlixfs, not about Lix.
package fakelixvold

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type forcedError struct {
	body   string
	status int
}

type object struct {
	data     []byte
	isDir    bool
	modified time.Time
}

// Server is the fake daemon.
type Server struct {
	mu      sync.Mutex
	objects map[string]*object

	token      string
	org        string
	volume     string
	quotaBytes int64
	quotaInode int64

	// Unsupported lets a test force any operation name to return the
	// protocol's 409 lix_unsupported_operation envelope.
	Unsupported map[string]string

	// Fail injects N transient 503s for the next N matching requests, so the
	// client's retry path can be exercised.
	failRemaining map[string]int

	// forced returns a fixed body+status for every matching request, so a
	// test can reproduce an engine failure the fake cannot produce itself.
	forced map[string]forcedError

	hs *httptest.Server
}

// NewHandler builds the fake daemon as a plain http.Handler, without starting
// a listener. Used by cmd/fake-lixvold, which needs a fixed address.
func NewHandler(token, org, volume string) *Server {
	return &Server{
		objects:       map[string]*object{"/": {isDir: true, modified: time.Now()}},
		token:         token,
		org:           org,
		volume:        volume,
		Unsupported:   map[string]string{},
		failRemaining: map[string]int{},
		forced:        map[string]forcedError{},
	}
}

// New starts a fake daemon and returns it. Call Close when done.
func New(token, org, volume string) *Server {
	s := &Server{
		objects:       map[string]*object{"/": {isDir: true, modified: time.Now()}},
		token:         token,
		org:           org,
		volume:        volume,
		Unsupported:   map[string]string{},
		failRemaining: map[string]int{},
		forced:        map[string]forcedError{},
	}
	s.hs = httptest.NewServer(s)
	return s
}

// URL is the base URL to give client.Config.BaseURL.
func (s *Server) URL() string { return s.hs.URL }

// Close shuts the server down.
func (s *Server) Close() { s.hs.Close() }

// SetQuota sets the values reported by GET /volumes/:id.
func (s *Server) SetQuota(bytes, inodes int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.quotaBytes, s.quotaInode = bytes, inodes
}

// FailWith makes every request matching `key` (e.g. "PUT /files") return the
// given JSON body and status, until cleared with an empty body.
func (s *Server) FailWith(key, body string, status int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if body == "" {
		delete(s.forced, key)
		return
	}
	s.forced[key] = forcedError{body: body, status: status}
}

// InjectFailures makes the next n requests whose method+suffix matches `key`
// return 503.
func (s *Server) InjectFailures(key string, n int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failRemaining[key] = n
}

// Paths returns every stored path, sorted (for assertions).
func (s *Server) Paths() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(s.objects))
	for p := range s.objects {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

// Content returns the stored bytes for a path.
func (s *Server) Content(path string) ([]byte, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.objects[path]
	if !ok || o.isDir {
		return nil, false
	}
	return append([]byte(nil), o.data...), true
}

// Put stores bytes directly (test setup).
func (s *Server) Put(path string, data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.mkParents(path)
	s.objects[path] = &object{data: append([]byte(nil), data...), modified: time.Now()}
}

func etagOf(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:16])
}

func (s *Server) fail(w http.ResponseWriter, status int, code, op, msg, reason string) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": msg, "code": code, "operation": op, "reason": reason,
	})
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if got := r.Header.Get("authorization"); got != "Bearer "+s.token {
		s.fail(w, http.StatusUnauthorized, "lix_unauthorized", "", "bad token", "")
		return
	}
	prefix := "/lixvol/v1/orgs/" + s.org + "/volumes/" + s.volume
	if !strings.HasPrefix(r.URL.Path, prefix) {
		s.fail(w, http.StatusForbidden, "lix_wrong_tenant", "", "org/volume mismatch", "")
		return
	}
	suffix := strings.TrimPrefix(r.URL.Path, prefix)

	key := r.Method + " " + suffix
	s.mu.Lock()
	if n := s.failRemaining[key]; n > 0 {
		s.failRemaining[key] = n - 1
		s.mu.Unlock()
		s.fail(w, http.StatusServiceUnavailable, "lix_transient", "", "injected failure", "")
		return
	}
	if fe, ok := s.forced[key]; ok {
		s.mu.Unlock()
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(fe.status)
		_, _ = w.Write([]byte(fe.body))
		return
	}
	if reason, ok := s.Unsupported[key]; ok {
		s.mu.Unlock()
		s.fail(w, http.StatusConflict, "lix_unsupported_operation", suffix,
			"operation not supported", reason)
		return
	}
	s.mu.Unlock()

	switch {
	case suffix == "" && r.Method == http.MethodGet:
		s.handleVolume(w)
	case suffix == "/files" && r.Method == http.MethodGet:
		s.handleGet(w, r)
	case suffix == "/files" && r.Method == http.MethodPut:
		s.handlePut(w, r)
	case suffix == "/files" && r.Method == http.MethodDelete:
		s.handleDelete(w, r)
	case suffix == "/files/stat" && r.Method == http.MethodGet:
		s.handleStat(w, r)
	case suffix == "/files/list" && r.Method == http.MethodGet:
		s.handleList(w, r)
	case suffix == "/files/mkdir" && r.Method == http.MethodPost:
		s.handleMkdir(w, r)
	case suffix == "/files/copy" && r.Method == http.MethodPost:
		s.handleCopyMove(w, r, false)
	case suffix == "/files/move" && r.Method == http.MethodPost:
		s.handleCopyMove(w, r, true)
	case suffix == "/sync/barrier" && r.Method == http.MethodPost:
		// No lix-server behind the fake, and the protocol is explicit that the
		// barrier must never answer proven:true without a server read-back.
		s.fail(w, http.StatusConflict, "lix_no_remote_configured", "barrier",
			"no lix-server is configured for this volume", "")
	default:
		s.fail(w, http.StatusNotFound, "lix_no_route", suffix, "no such route", "")
	}
}

func (s *Server) handleVolume(w http.ResponseWriter) {
	s.mu.Lock()
	var usage int64
	var objs, inodes int64
	for _, o := range s.objects {
		inodes++
		if !o.isDir {
			objs++
			usage += int64(len(o.data))
		}
	}
	qb, qi := s.quotaBytes, s.quotaInode
	s.mu.Unlock()
	writeJSON(w, map[string]any{
		"volumeId": s.volume, "usageBytes": usage, "objectCount": objs,
		"inodeCount": inodes, "branchId": "main", "headCommitId": "c-fake",
		"sizeBytes": qb, "inodeQuota": qi,
	})
}

func (s *Server) handleGet(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("path")
	s.mu.Lock()
	o, ok := s.objects[p]
	var data []byte
	if ok && !o.isDir {
		data = append([]byte(nil), o.data...)
	}
	s.mu.Unlock()
	if !ok {
		s.fail(w, http.StatusNotFound, "lix_not_found", "get", "no such path: "+p, "")
		return
	}
	if o.isDir {
		s.fail(w, http.StatusConflict, "lix_is_directory", "get", "path is a directory", "")
		return
	}
	w.Header().Set("etag", `"`+etagOf(data)+`"`)
	w.Header().Set("content-type", "application/octet-stream")
	_, _ = w.Write(data)
}

func (s *Server) handlePut(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("path")
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	if o, ok := s.objects[p]; ok && o.isDir {
		s.mu.Unlock()
		s.fail(w, http.StatusConflict, "lix_is_directory", "put", "path is a directory", "")
		return
	}
	if s.quotaBytes > 0 {
		var usage int64
		for op, o := range s.objects {
			if !o.isDir && op != p {
				usage += int64(len(o.data))
			}
		}
		if usage+int64(len(body)) > s.quotaBytes {
			s.mu.Unlock()
			s.fail(w, http.StatusInsufficientStorage, "lix_quota_exceeded", "put",
				"volume quota exceeded", "")
			return
		}
	}
	s.mkParents(p)
	s.objects[p] = &object{data: body, modified: time.Now()}
	s.mu.Unlock()
	writeJSON(w, map[string]any{"path": p, "sizeBytes": len(body), "commitId": "c-" + etagOf(body)})
}

// mkParents mirrors the real model: a lix_file row carries its own path, so a
// directory only exists as a derived fact about the rows beneath it. The fake
// materialises the parents so list/stat behave like a tree.
func (s *Server) mkParents(p string) {
	for i := strings.LastIndexByte(p, '/'); i > 0; {
		d := p[:i]
		if _, ok := s.objects[d]; ok {
			break
		}
		s.objects[d] = &object{isDir: true, modified: time.Now()}
		p = d
		i = strings.LastIndexByte(p, '/')
	}
}

func (s *Server) handleStat(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("path")
	s.mu.Lock()
	o, ok := s.objects[p]
	var out map[string]any
	if ok {
		typ := "file"
		if o.isDir {
			typ = "directory"
		}
		out = map[string]any{
			"path": p, "type": typ, "sizeBytes": len(o.data),
			"etag": etagOf(o.data), "lastModified": o.modified.UTC().Format(time.RFC3339Nano),
		}
	}
	s.mu.Unlock()
	if !ok {
		s.fail(w, http.StatusNotFound, "lix_not_found", "stat", "no such path: "+p, "")
		return
	}
	writeJSON(w, out)
}

func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("path")
	if p == "" {
		p = "/"
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	cursor := r.URL.Query().Get("cursor")

	s.mu.Lock()
	if o, ok := s.objects[p]; !ok {
		s.mu.Unlock()
		s.fail(w, http.StatusNotFound, "lix_not_found", "list", "no such path: "+p, "")
		return
	} else if !o.isDir {
		s.mu.Unlock()
		s.fail(w, http.StatusConflict, "lix_not_a_directory", "list", "not a directory", "")
		return
	}
	prefix := p
	if prefix != "/" {
		prefix += "/"
	}
	var names []string
	for op := range s.objects {
		if op == p || !strings.HasPrefix(op, prefix) {
			continue
		}
		rest := op[len(prefix):]
		if rest == "" || strings.Contains(rest, "/") {
			continue
		}
		names = append(names, rest)
	}
	sort.Strings(names)
	entries := make([]map[string]any, 0, len(names))
	for _, nm := range names {
		o := s.objects[prefix+nm]
		typ := "file"
		if o.isDir {
			typ = "directory"
		}
		entries = append(entries, map[string]any{
			"name": nm, "path": prefix + nm, "type": typ,
			"sizeBytes": len(o.data), "etag": etagOf(o.data),
			"lastModified": o.modified.UTC().Format(time.RFC3339Nano),
		})
	}
	s.mu.Unlock()

	start := 0
	if cursor != "" {
		start, _ = strconv.Atoi(cursor)
	}
	if start > len(entries) {
		start = len(entries)
	}
	end := len(entries)
	next := ""
	if limit > 0 && start+limit < end {
		end = start + limit
		next = strconv.Itoa(end)
	}
	writeJSON(w, map[string]any{"path": p, "entries": entries[start:end], "nextCursor": next})
}

func (s *Server) handleMkdir(w http.ResponseWriter, r *http.Request) {
	var body struct{ Path string }
	_ = json.NewDecoder(r.Body).Decode(&body)
	s.mu.Lock()
	if o, ok := s.objects[body.Path]; ok {
		s.mu.Unlock()
		if o.isDir {
			s.fail(w, http.StatusConflict, "lix_already_exists", "mkdir", "already exists", "")
		} else {
			s.fail(w, http.StatusConflict, "lix_already_exists", "mkdir", "a file exists at that path", "")
		}
		return
	}
	s.mkParents(body.Path)
	s.objects[body.Path] = &object{isDir: true, modified: time.Now()}
	s.mu.Unlock()
	writeJSON(w, map[string]any{"path": body.Path, "type": "directory"})
}

func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path      string
		Recursive bool
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	s.mu.Lock()
	if _, ok := s.objects[body.Path]; !ok {
		s.mu.Unlock()
		s.fail(w, http.StatusNotFound, "lix_not_found", "delete", "no such path", "")
		return
	}
	prefix := body.Path + "/"
	var kids []string
	for p := range s.objects {
		if strings.HasPrefix(p, prefix) {
			kids = append(kids, p)
		}
	}
	if len(kids) > 0 && !body.Recursive {
		s.mu.Unlock()
		s.fail(w, http.StatusConflict, "lix_not_empty", "delete", "directory not empty", "")
		return
	}
	for _, k := range kids {
		delete(s.objects, k)
	}
	delete(s.objects, body.Path)
	s.mu.Unlock()
	writeJSON(w, map[string]any{"path": body.Path, "deleted": true,
		"recursive": body.Recursive, "commitId": "c-del"})
}

func (s *Server) handleCopyMove(w http.ResponseWriter, r *http.Request, move bool) {
	var body struct {
		SourcePath      string
		DestinationPath string
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.objects[body.SourcePath]; !ok {
		s.fail(w, http.StatusNotFound, "lix_not_found", "move", "no such source", "")
		return
	}
	s.mkParents(body.DestinationPath)

	// Move the subtree too; a directory in Lix is only the set of rows under
	// its prefix, so a directory move is a prefix rewrite.
	prefix := body.SourcePath + "/"
	var kids []string
	for p := range s.objects {
		if strings.HasPrefix(p, prefix) {
			kids = append(kids, p)
		}
	}
	// Destination is replaced, as POSIX rename requires.
	dprefix := body.DestinationPath + "/"
	for p := range s.objects {
		if p == body.DestinationPath || strings.HasPrefix(p, dprefix) {
			delete(s.objects, p)
		}
	}
	cp := func(from, to string) {
		o := s.objects[from]
		s.objects[to] = &object{data: append([]byte(nil), o.data...), isDir: o.isDir, modified: time.Now()}
	}
	cp(body.SourcePath, body.DestinationPath)
	for _, k := range kids {
		cp(k, body.DestinationPath+k[len(body.SourcePath):])
	}
	if move {
		delete(s.objects, body.SourcePath)
		for _, k := range kids {
			delete(s.objects, k)
		}
	}
	writeJSON(w, map[string]any{"commitId": "c-mv"})
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
