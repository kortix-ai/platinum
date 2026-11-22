package fileapi

// The shared volumes' side of volume format 2 for the control plane:
//
//	GET /v1/volumes/{vol}/reach   every chunk the volume can still read, one
//	                              sha256 hex per line, then "end" (metad
//	                              Reach): what the block sweep keeps of the
//	                              volume's org store (apps/api/src/vol/sweep.ts);
//	                              a volume metad does not have names none

import (
	"io"
	"net/http"
	"net/url"
)

func (a *API) format2Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/volumes/{vol}/reach", a.auth(a.hReach, false))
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
