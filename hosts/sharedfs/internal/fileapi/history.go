package fileapi

// Version history: snapshots (named stamps), fork, restore and the
// retention pass, for the control plane.
//
//	GET    /v1/volumes/{vol}/snapshots                   {"head", "snapshots": [Snap]}
//	POST   /v1/volumes/{vol}/snapshots?name&kind&at&replace   Snap
//	DELETE /v1/volumes/{vol}/snapshots?name              {"deleted": true}
//	POST   /v1/volumes/{vol}/fork?child&at               {"stamp"}
//	GET    /v1/volumes/{vol}/changes?from&to             {"changed", "deleted", ...} (hChanges)
//	POST   /v1/volumes/{vol}/restore?at&path             RestoreResult
//	POST   /v1/volumes/{vol}/retain     body RetainReq   RetainResult
//
// None of them copies a chunk: a snapshot and a fork are a stamp, and a
// restore publishes the earlier versions' chunk lists (restore.go).

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (a *API) historyRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/volumes/{vol}/snapshots", a.auth(a.hSnapshots, false))
	mux.HandleFunc("GET /v1/volumes/{vol}/changes", a.auth(a.hChanges, false))
	mux.HandleFunc("POST /v1/volumes/{vol}/snapshots", a.auth(a.hSnapshot, true))
	mux.HandleFunc("DELETE /v1/volumes/{vol}/snapshots", a.auth(a.hUnsnapshot, true))
	mux.HandleFunc("POST /v1/volumes/{vol}/fork", a.authFork(a.hFork))
	mux.HandleFunc("POST /v1/volumes/{vol}/restore", a.auth(a.hRestore, true))
	mux.HandleFunc("POST /v1/volumes/{vol}/retain", a.auth(a.hRetain, true))
}

// live opens a live (not time-travel) session; with create, a volume never
// written is created first (a snapshot or fork of it is of an empty root).
// mode: the credential it presents (dialOpt).
func (a *API) live(vol string, create bool, mode string) (*sess, error) {
	return a.dialOpt(vol, "", create, mode)
}

func (a *API) hSnapshots(w http.ResponseWriter, r *http.Request) {
	s, err := a.live(r.PathValue("vol"), false, access.RO)
	if errors.Is(err, errNoVolume) {
		writeJSON(w, 200, map[string]any{"head": nil, "snapshots": []wire2.Snap{}})
		return
	}
	if err != nil {
		fail(w, err)
		return
	}
	defer s.close()
	resp, err := s.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshots}})
	if err != nil {
		fail(w, err)
		return
	}
	ss := resp.Snaps
	if ss == nil {
		ss = []wire2.Snap{}
	}
	writeJSON(w, 200, map[string]any{"head": s.head, "snapshots": ss})
}

func validSnapName(n string) bool { return n != "" && len(n) <= 200 }

func (a *API) hSnapshot(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	name, kind, at := q.Get("name"), q.Get("kind"), q.Get("at")
	if !validSnapName(name) {
		fail(w, aerr(400, "bad_request", "name is required (at most 200 bytes)"))
		return
	}
	if at != "" && !validStamp(at) {
		fail(w, aerr(400, "bad_request", "at must be a stamp (20 hex digits)"))
		return
	}
	s, err := a.live(r.PathValue("vol"), true, access.RW)
	if err != nil {
		fail(w, err)
		return
	}
	defer s.close()
	resp, err := s.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: name}, SnapKind: kind, AtStamp: at, Replace: qBool(r, "replace")})
	if err != nil {
		switch errnoOf(err) {
		case wire2.EEXIST:
			fail(w, aerr(409, "snapshot_exists", "a snapshot of that name exists"))
		case wire2.EINVAL:
			fail(w, aerr(400, "bad_request", resp.Detail))
		default:
			fail(w, err)
		}
		return
	}
	out := wire2.Snap{Name: name, Stamp: resp.Stamp, Kind: kind}
	if len(resp.Snaps) == 1 {
		out = resp.Snaps[0]
	}
	writeJSON(w, 201, out)
}

func (a *API) hUnsnapshot(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	if !validSnapName(name) {
		fail(w, aerr(400, "bad_request", "name is required"))
		return
	}
	s, err := a.live(r.PathValue("vol"), false, access.RW)
	if errors.Is(err, errNoVolume) {
		fail(w, aerr(404, "snapshot_not_found", "no such snapshot"))
		return
	}
	if err != nil {
		fail(w, err)
		return
	}
	defer s.close()
	if _, err := s.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnsnapshot, Name: name}}); err != nil {
		if errnoOf(err) == wire2.ENOENT {
			fail(w, aerr(404, "snapshot_not_found", "no such snapshot"))
			return
		}
		fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"deleted": true})
}

func (a *API) hFork(w http.ResponseWriter, r *http.Request) {
	child, at := r.URL.Query().Get("child"), r.URL.Query().Get("at")
	if !validVol(child) {
		fail(w, aerr(400, "bad_request", "child must be a volume name"))
		return
	}
	if at != "" && !validStamp(at) {
		fail(w, aerr(400, "bad_request", "at must be a stamp (20 hex digits)"))
		return
	}
	// the session presents a fork credential (vol read, child written): the
	// one-volume kind may not fork (metad/access.go)
	vol := r.PathValue("vol")
	s, err := a.dialWith(vol, "", true, func(cid string) string { return a.mintFork(cid, vol, child) })
	if err != nil {
		fail(w, err)
		return
	}
	defer s.close()
	// counting what an earlier point held can take longer than a plain op
	resp, err := s.doT(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: child}, AtStamp: at}, 50*time.Second)
	if err != nil {
		switch errnoOf(err) {
		case wire2.EEXIST:
			fail(w, aerr(409, "volume_exists", "the fork's volume exists"))
		case wire2.EINVAL:
			fail(w, aerr(422, "fork_refused", resp.Detail))
		default:
			fail(w, err)
		}
		return
	}
	out := map[string]any{"stamp": resp.Stamp}
	if st := resp.Statfs; st != nil {
		out["files"], out["bytes"] = st.Files, st.Bytes
	}
	writeJSON(w, 201, out)
}

func (a *API) hRestore(w http.ResponseWriter, r *http.Request) {
	at := r.URL.Query().Get("at")
	if !validStamp(at) {
		fail(w, aerr(400, "bad_request", "at must be a stamp (20 hex digits)"))
		return
	}
	parts, err := split(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	res, err := a.restore(r.PathValue("vol"), parts, at)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, res)
}

func (a *API) hRetain(w http.ResponseWriter, r *http.Request) {
	var req wire2.RetainReq
	b, _ := io.ReadAll(io.LimitReader(r.Body, 1<<16))
	if err := json.Unmarshal(b, &req); err != nil || req.KeepLast < 1 || req.Days <= 0 {
		fail(w, aerr(400, "bad_request", "body: {keep_last >= 1, days > 0, auto?, gc_every_s?}"))
		return
	}
	s, err := a.live(r.PathValue("vol"), false, access.RW)
	if errors.Is(err, errNoVolume) {
		writeJSON(w, 200, wire2.RetainResult{})
		return
	}
	if err != nil {
		fail(w, err)
		return
	}
	defer s.close()
	// a pass with history GC reads every history row of the volume
	resp, err := s.doT(wire2.ReqL{Req: wire2.Req{Op: wire2.ORetain}, Retain: &req}, 30*time.Minute)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, resp.Retained)
}

// hChanges: GET /v1/volumes/{vol}/changes?from=STAMP&to=STAMP: what the
// volume's writes changed between two stamps, from its log (metad
// changes.go): {changed, deleted, created, modified, moved, events,
// truncated}. 409 log_trimmed when the log no longer reaches back to from.
func (a *API) hChanges(w http.ResponseWriter, r *http.Request) {
	q := url.Values{"from": {r.URL.Query().Get("from")}, "to": {r.URL.Query().Get("to")}}
	resp, err := a.hc.Get(a.httpBase + "/vol/" + url.PathEscape(r.PathValue("vol")) + "/changes?" + q.Encode())
	if err != nil {
		fail(w, aerr(503, "unavailable", err.Error()))
		return
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	switch resp.StatusCode {
	case 200:
		w.Header().Set("Content-Type", "application/json")
		w.Write(b)
	case 409:
		fail(w, aerr(409, "log_trimmed", "the volume's log no longer reaches back to from"))
	case 404:
		fail(w, aerr(404, "path_not_found", "no such volume"))
	case 400:
		fail(w, aerr(400, "bad_request", strings.TrimSpace(string(b))))
	default:
		fail(w, aerr(503, "unavailable", strings.TrimSpace(string(b))))
	}
}
