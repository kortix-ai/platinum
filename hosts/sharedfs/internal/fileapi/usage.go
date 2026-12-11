package fileapi

// Usage and quotas, for the control plane's metering (metad/quota.go):
//
//	GET  /v1/volumes/{vol}/usage                 one volume's usage
//	PUT  /v1/volumes/{vol}/quota?max_bytes=N     its byte quota (0 = no room, "none" = no quota)
//	POST /v1/usage   {"volumes":[{"id","max_bytes"?,"org"?,"org_write_ops"?}]}
//	                 sets each quota (and org, and the org's write budget:
//	                 ops/s, 0 = metad's default) named, answers every volume's usage:
//	                 {"volumes":{"<id>":{files,bytes,stored,stored_exact,…}}}
//
// metad serves these on its loopback-only HTTP port; the API proxies them
// with its token.

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"sync"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
)

// usageBatchMax: volumes one POST /v1/usage names, at most.
const usageBatchMax = 1000

func (a *API) metadUsage(vol string) (json.RawMessage, error) {
	resp, err := a.hc.Get(a.httpBase + "/vol/" + url.PathEscape(vol) + "/usage")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("metad usage %s: %s %s", vol, resp.Status, b)
	}
	return b, nil
}

// metadSetQuota sets vol's byte quota: max bytes (0: no room), < 0: none.
func (a *API) metadSetQuota(vol string, max int64) error {
	m := "none"
	if max >= 0 {
		m = strconv.FormatInt(max, 10)
	}
	req, _ := http.NewRequest(http.MethodPut, a.httpBase+"/vol/"+url.PathEscape(vol)+"/quota?max="+m, nil)
	resp, err := a.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("metad quota %s: %s %s", vol, resp.Status, b)
	}
	// this API's own writer of the volume learns it now, not at its next probe
	a.w.mu.Lock()
	var c *client2.Client
	if w := a.w.vols[vol]; w != nil {
		c = w.c
	}
	a.w.mu.Unlock()
	if c != nil {
		c.QuotaChanged()
	}
	return nil
}

func (a *API) metadSetOrg(vol, org string) error {
	req, _ := http.NewRequest(http.MethodPut, a.httpBase+"/vol/"+url.PathEscape(vol)+"/org?org="+url.QueryEscape(org), nil)
	resp, err := a.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("metad org %s: %s %s", vol, resp.Status, b)
	}
	return nil
}

// metadSetOrgWriteOps sets org's write budget at metad (ops/s; 0: the default).
func (a *API) metadSetOrgWriteOps(org string, ops int64) error {
	req, _ := http.NewRequest(http.MethodPut, a.httpBase+"/org/"+url.PathEscape(org)+"/write-ops?ops="+strconv.FormatInt(ops, 10), nil)
	resp, err := a.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("metad org write ops %s: %s %s", org, resp.Status, b)
	}
	return nil
}

func (a *API) hUsage(w http.ResponseWriter, r *http.Request) {
	b, err := a.metadUsage(r.PathValue("vol"))
	if err != nil {
		fail(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(b)
}

func (a *API) hQuota(w http.ResponseWriter, r *http.Request) {
	max, err := int64(-1), error(nil)
	if s := r.URL.Query().Get("max_bytes"); s != "none" {
		max, err = strconv.ParseInt(s, 10, 64)
	}
	if err != nil || max < -1 {
		fail(w, aerr(400, "bad_request", `max_bytes must be a byte count (0 = no room) or "none"`))
		return
	}
	if err := a.metadSetQuota(r.PathValue("vol"), max); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]int64{"max_bytes": max})
}

func (a *API) hUsageBatch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Volumes []struct {
			ID       string `json:"id"`
			MaxBytes *int64 `json:"max_bytes"` // the byte quota (0: no room); absent: left as it is
			NoLimit  bool   `json:"no_limit"`  // no quota (an older control plane sent max_bytes 0)
			Org      string `json:"org"`       // the volume's org: whose store holds its chunks (metad volorg.go)
			// the org's write ops per second at metad (metad orgfair.go); 0: the default; absent: left as it is
			OrgWriteOps *int64 `json:"org_write_ops"`
		} `json:"volumes"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&body); err != nil || len(body.Volumes) > usageBatchMax {
		fail(w, aerr(400, "bad_request", fmt.Sprintf("send {\"volumes\":[{\"id\",\"max_bytes\"}]}, at most %d", usageBatchMax)))
		return
	}
	for _, v := range body.Volumes {
		if !validVol(v.ID) || v.MaxBytes != nil && *v.MaxBytes < 0 || v.OrgWriteOps != nil && (*v.OrgWriteOps < 0 || v.Org == "") {
			fail(w, aerr(400, "bad_request", "bad volume id, max_bytes or org_write_ops"))
			return
		}
	}
	out := map[string]json.RawMessage{}
	errs := map[string]string{}
	// each org's write budget once, before its volumes are read
	budgets := map[string]int64{}
	for _, v := range body.Volumes {
		if v.OrgWriteOps != nil {
			budgets[v.Org] = *v.OrgWriteOps
		}
	}
	for org, ops := range budgets {
		if err := a.metadSetOrgWriteOps(org, ops); err != nil {
			errs["org:"+org] = err.Error()
		}
	}
	var mu sync.Mutex
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for _, v := range body.Volumes {
		wg.Add(1)
		sem <- struct{}{}
		max := v.MaxBytes
		if v.NoLimit {
			none := int64(-1)
			max = &none
		}
		go func(id string, max *int64, org string) {
			defer func() { <-sem; wg.Done() }()
			var err error
			if org != "" {
				err = a.metadSetOrg(id, org)
			}
			if max != nil && err == nil {
				err = a.metadSetQuota(id, *max)
			}
			var u json.RawMessage
			if err == nil {
				u, err = a.metadUsage(id)
			}
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs[id] = err.Error()
				return
			}
			out[id] = u
		}(v.ID, max, v.Org)
	}
	wg.Wait()
	writeJSON(w, 200, map[string]any{"volumes": out, "errors": errs})
}
