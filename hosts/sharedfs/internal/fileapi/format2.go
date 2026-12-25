package fileapi

// The shared volumes' side of volume format 2 for the control plane:
//
//	GET /v1/volumes/{vol}/reach   every chunk the volume can still read, one
//	                              sha256 hex per line, then "end" (metad
//	                              Reach): what the block sweep keeps of the
//	                              volume's org store (apps/api/src/vol/sweep.ts);
//	                              a volume metad does not have names none
//	POST /v1/volumes/{vol}/adopt  a file whose content is format 2 pieces
//	                              already in the volume's org store (a block
//	                              volume's file): only recipes are stored

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (a *API) format2Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/volumes/{vol}/conversion-fence", a.auth(a.hConversionFence, false))
	mux.HandleFunc("POST /v1/volumes/{vol}/conversion-fence", a.auth(a.hConversionFence, true))
	mux.HandleFunc("GET /v1/volumes/{vol}/reach", a.auth(a.hReach, false))
	mux.HandleFunc("POST /v1/volumes/{vol}/adopt", a.auth(a.hAdopt, true))
}

func (a *API) hReach(w http.ResponseWriter, r *http.Request) {
	resp, err := a.hcStream().Get(a.httpBase + "/vol/" + url.PathEscape(r.PathValue("vol")) + "/reach")
	if err != nil {
		fail(w, aerr(503, "unavailable", err.Error()))
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode == 404 { // metad has no such volume: it names no chunk
		w.Header().Set("Content-Type", "text/plain")
		io.WriteString(w, "end\n")
		return
	}
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		fail(w, aerr(503, "unavailable", string(b)))
		return
	}
	w.Header().Set("Content-Type", "text/plain")
	io.Copy(w, resp.Body)
}

// hcStream is a client with no overall timeout: a reach streams for as long
// as the volume's history takes to walk.
func (a *API) hcStream() *http.Client { return &http.Client{Transport: a.hc.Transport} }

// adoptBody is POST /v1/volumes/{vol}/adopt's body: the file's size and its
// content as spans of format 2 pieces already in the volume's org store
// (metad AdoptReq; adopt.go there has the rules).
type adoptBody = json.RawMessage

// hAdopt: POST /v1/volumes/{vol}/adopt?path&org&mtime_ms&mode&mkdirs, body
// {"size", "refs": [{sha, pack, off, stored, frame_raw, at, raw}],
// "spans": [{off, len, ref, ref_off}]}: creates (or replaces) the file at
// path whose content is those pieces, storing no file bytes again (a block
// volume's file converted to a shared volume; metad Adopt). Answers the
// file's entry, as a PUT of the bytes would.
func (a *API) hAdopt(w http.ResponseWriter, r *http.Request) {
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	var o putOpts
	o.Size = -1
	o.Mkdirs = r.URL.Query().Get("mkdirs") != ""
	if v := r.URL.Query().Get("mtime_ms"); v != "" {
		if o.MtimeMs, err = strconv.ParseInt(v, 10, 64); err != nil || o.MtimeMs <= 0 {
			fail(w, aerr(400, "bad_request", "mtime_ms must be a positive integer"))
			return
		}
	}
	if v := r.URL.Query().Get("mode"); v != "" {
		m, err := strconv.ParseUint(v, 8, 32)
		if err != nil || m > 0o7777 {
			fail(w, aerr(400, "bad_request", "mode must be octal permission bits"))
			return
		}
		// Strip SUID/SGID bits so adopted entries cannot plant privileged binaries.
		o.Mode, o.ModeSet = uint32(m)&0o1777, true
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 256<<20))
	if err != nil {
		fail(w, aerr(400, "bad_request", err.Error()))
		return
	}
	var head struct {
		Size int64 `json:"size"`
	}
	if err := json.Unmarshal(body, &head); err != nil || head.Size < 0 {
		fail(w, aerr(400, "bad_request", "send {\"size\", \"refs\", \"spans\"}"))
		return
	}
	org := r.URL.Query().Get("org")
	if org == "" {
		fail(w, aerr(400, "bad_request", "org is required: the org whose store holds the pieces"))
		return
	}
	vol := r.PathValue("vol")
	e, err := a.adopt(vol, org, parts, adoptBody(body), head.Size, o)
	if err != nil {
		fail(w, err)
		return
	}
	a.answer(w, r, 201, e)
}

// metadAdopt asks metad for the chunk names of the file (storing their
// recipes).
func (a *API) metadAdopt(vol string, body adoptBody) ([]string, error) {
	resp, err := a.hcStream().Post(a.httpBase+"/vol/"+url.PathEscape(vol)+"/adopt", "application/json", bytes.NewReader(body))
	if err != nil {
		return nil, aerr(503, "unavailable", err.Error())
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if resp.StatusCode != 200 {
		code := 503
		if resp.StatusCode == 400 || resp.StatusCode == 409 {
			code = resp.StatusCode
		}
		return nil, aerr(code, "bad_request", "adopt: "+strings.TrimSpace(string(b)))
	}
	var out struct {
		Chunks []string `json:"chunks"`
	}
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out.Chunks, nil
}

// adopt creates or replaces the file at parts whose content is the pieces
// body names, as put does with bytes: under a temporary name, renamed over
// the real one once complete.
func (a *API) adopt(vol, org string, parts []string, body adoptBody, size int64, o putOpts) (Entry, error) {
	path := joinPath(parts)
	if len(parts) == 0 {
		return Entry{}, aerr(400, "bad_request", "the path must name a file, not the root")
	}
	name := parts[len(parts)-1]
	if hidden(name) {
		return Entry{}, aerr(400, "bad_request", "the path names a reserved file")
	}
	if err := a.metadSetOrg(vol, org); err != nil {
		return Entry{}, aerr(409, "bad_request", err.Error())
	}
	c, release, err := a.acquire(vol) // opens (creates) the volume
	if err != nil {
		return Entry{}, err
	}
	defer release()
	chunks, err := a.metadAdopt(vol, body)
	if err != nil {
		return Entry{}, err
	}
	dir, err := dirOf(c, parts[:len(parts)-1], o.Mkdirs)
	if err != nil {
		return Entry{}, err
	}
	if cur, e := c.LibServerLookup(dir, name); e == 0 && cur.Type == "d" {
		return Entry{}, aerr(409, "is_a_directory", path+" is a folder")
	}
	tmp := tmpPrefix + randHex(6) + "-" + name
	if len(tmp) > 255 {
		tmp = tmp[:255]
	}
	mode := o.Mode
	if mode == 0 {
		mode = 0o644
	}
	ino, e := c.LibCreate(dir, tmp, mode)
	if e != 0 {
		return Entry{}, errnoError(e, path)
	}
	ok := false
	defer func() {
		if !ok {
			c.LibUnlink(dir, tmp)
		}
	}()
	if _, e := c.LibPublishList(ino, size, o.MtimeMs*1e6, chunks, nil); e != 0 {
		return Entry{}, errnoError(e, path)
	}
	if o.ModeSet && o.Mode == 0 {
		if _, errno := c.LibSetattr(ino, wire2.SetMode, 0, 0); errno != 0 {
			return Entry{}, errnoError(errno, path)
		}
	}
	if e := c.LibRenameFlags(dir, tmp, dir, name, 0); e != 0 {
		return Entry{}, errnoError(e, path)
	}
	ok = true
	in, e := c.LibServerLookup(dir, name)
	if e != 0 {
		return Entry{}, errnoError(e, path)
	}
	return entryOf(path, in), nil
}

// The metadata endpoint is loopback only. Require the same per-volume CP
// credentials as any other change before forwarding a fence transition.
func (a *API) hConversionFence(w http.ResponseWriter, r *http.Request) {
	// Let PUT finish its temporary create + rename before freezing. Stop
	// admitting local writers first so a busy volume can actually drain.
	// The transactional check in metad covers writers on other servers.
	if r.Method == http.MethodPost && r.URL.Query().Get("state") == "frozen" {
		vol := r.PathValue("vol")
		a.w.mu.Lock()
		if a.w.draining[vol] {
			a.w.mu.Unlock()
			fail(w, errBusy)
			return
		}
		if a.w.draining == nil {
			a.w.draining = make(map[string]bool)
		}
		a.w.draining[vol] = true
		a.w.mu.Unlock()
		defer func() { a.w.mu.Lock(); delete(a.w.draining, vol); a.w.mu.Unlock() }()
		deadline := time.NewTimer(5 * time.Second)
		defer deadline.Stop()
		for {
			a.w.mu.Lock()
			wr := a.w.vols[vol]
			idle := wr == nil || wr.refs == 0
			a.w.mu.Unlock()
			if idle {
				break
			}
			select {
			case <-r.Context().Done():
				return
			case <-deadline.C:
				fail(w, errBusy)
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	u := a.httpBase + "/vol/" + url.PathEscape(r.PathValue("vol")) + "/conversion-fence?" + r.URL.Query().Encode()
	req, err := http.NewRequestWithContext(r.Context(), r.Method, u, nil)
	if err != nil {
		fail(w, err)
		return
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		fail(w, err)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode == 409 {
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		fail(w, aerr(409, "conversion_busy", strings.TrimSpace(string(detail))))
		return
	}
	if resp.StatusCode != 200 {
		fail(w, aerr(503, "unavailable", "conversion fence unavailable"))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	io.Copy(w, io.LimitReader(resp.Body, 1024))
}
