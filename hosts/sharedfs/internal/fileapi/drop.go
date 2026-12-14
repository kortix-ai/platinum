package fileapi

// Deleting a volume's metadata (metad/drop.go), for the control plane:
//
//	POST /v1/volumes/{vol}/drop?wait=SECONDS
//	     {"state": "dropped" | "retired" | "dropping", "children": [...], ...}
//
// 200 once dropped (or retired: forks still read it; their own drop
// finishes it), 202 while the drop is still running. Idempotent: the
// control plane calls it until it answers dropped or retired. This API's
// own writer of the volume is closed first.

import (
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

func (a *API) hDrop(w http.ResponseWriter, r *http.Request) {
	vol := r.PathValue("vol")
	wait := 25
	if q := r.URL.Query().Get("wait"); q != "" {
		n, err := strconv.Atoi(q)
		if err != nil || n < 0 || n > 600 {
			fail(w, aerr(400, "bad_request", "wait is seconds, 0..600"))
			return
		}
		wait = n
	}
	a.dropWriter(vol)
	hc := &http.Client{Timeout: time.Duration(wait+30) * time.Second, Transport: a.hc.Transport}
	resp, err := hc.Post(a.httpBase+"/vol/"+url.PathEscape(vol)+"/drop?wait="+strconv.Itoa(wait), "", nil)
	if err != nil {
		fail(w, err)
		return
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != 200 && resp.StatusCode != 202 {
		fail(w, aerr(503, "unavailable", "metad drop: "+resp.Status+" "+string(b)))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	w.Write(b)
}

// dropWriter closes and forgets this API's writer of vol.
func (a *API) dropWriter(vol string) {
	a.w.mu.Lock()
	wr := a.w.vols[vol]
	delete(a.w.vols, vol)
	a.w.mu.Unlock()
	if wr != nil && wr.c != nil {
		wr.c.Close()
	}
}
