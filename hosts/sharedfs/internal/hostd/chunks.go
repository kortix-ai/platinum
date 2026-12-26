package hostd

import (
	"bytes"
	"container/list"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// chunkCache serves the chunk HTTP routes to the host's guests. Chunks are
// content-addressed and immutable, so a cached copy is always correct. GET
// misses are fetched from metad once per host (concurrent misses of one sha
// wait for the same fetch). PUT is write-through: the guest gets 200 only
// after metad acked (its durability header is passed back); the bytes are
// then cached so other guests read them locally. /chunks/missing and HEAD
// of an uncached chunk ask metad (durability is metad's answer, never ours).
type chunkCache struct {
	s    *Server
	dir  string
	max  int64
	ups  []string
	hc   *http.Client
	pref int

	mu     sync.Mutex
	idx    map[string]*list.Element
	lru    *list.List // front = most recent; values *centry
	bytes  int64
	flight map[string]*cfetch
}

type centry struct {
	key  string
	org  string
	sha  string
	size int64
}

type cfetch struct {
	done chan struct{}
	data []byte
	code int
	err  error
}

func newChunkCache(s *Server, dir string, max int64, ups string) (*chunkCache, error) {
	c := &chunkCache{s: s, dir: dir, max: max, idx: map[string]*list.Element{}, lru: list.New(), flight: map[string]*cfetch{}}
	for _, a := range wire.Addrs(ups) {
		if !strings.HasPrefix(a, "http") {
			a = "http://" + a
		}
		c.ups = append(c.ups, strings.TrimRight(a, "/"))
	}
	tr := &http.Transport{MaxIdleConnsPerHost: 256, MaxConnsPerHost: 256, IdleConnTimeout: 90 * time.Second}
	c.hc = &http.Client{Transport: tr, Timeout: 120 * time.Second}
	if dir != "" {
		// P1 keeps no persistent index: start empty
		os.RemoveAll(dir)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, err
		}
	}
	return c, nil
}

// codecHeader marks a chunk body as the codec's stored form (see dedupe/codec.go).
const codecHeader = "X-Sfs-Codec"

func validSha(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func shaHex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func validOrg(s string) bool {
	if s == "" {
		return true
	}
	if len(s) > 128 || s == "." || s == ".." {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func chunkCacheKey(org, sha string) string { return org + "\x00" + sha }

func (c *chunkCache) path(org, sha string) string {
	dir := "_base"
	if org != "" {
		dir = org
	}
	return filepath.Join(c.dir, dir, sha[:2], sha)
}

func (c *chunkCache) get(org, sha string) []byte {
	if c.dir == "" {
		return nil
	}
	key := chunkCacheKey(org, sha)
	c.mu.Lock()
	e := c.idx[key]
	if e != nil {
		c.lru.MoveToFront(e)
	}
	c.mu.Unlock()
	if e == nil {
		return nil
	}
	b, err := os.ReadFile(c.path(org, sha))
	if err != nil { // the guest verifies the sha itself
		c.mu.Lock()
		if e2 := c.idx[key]; e2 == e {
			c.lru.Remove(e)
			delete(c.idx, key)
			c.bytes -= e.Value.(*centry).size
		}
		c.mu.Unlock()
		return nil
	}
	return b
}

func (c *chunkCache) has(org, sha string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.idx[chunkCacheKey(org, sha)] != nil
}

func (c *chunkCache) put(org, sha string, b []byte) {
	if c.dir == "" || int64(len(b)) > c.max {
		return
	}
	key := chunkCacheKey(org, sha)
	c.mu.Lock()
	if c.idx[key] != nil {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()
	p := c.path(org, sha)
	os.MkdirAll(filepath.Dir(p), 0o755)
	tmp := fmt.Sprintf("%s.tmp%d", p, time.Now().UnixNano())
	if os.WriteFile(tmp, b, 0o644) != nil || os.Rename(tmp, p) != nil {
		os.Remove(tmp)
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.idx[key] != nil {
		return
	}
	c.idx[key] = c.lru.PushFront(&centry{key: key, org: org, sha: sha, size: int64(len(b))})
	c.bytes += int64(len(b))
	for c.bytes > c.max && c.lru.Len() > 0 {
		e := c.lru.Back()
		ce := e.Value.(*centry)
		c.lru.Remove(e)
		delete(c.idx, ce.key)
		c.bytes -= ce.size
		os.Remove(c.path(ce.org, ce.sha))
		c.s.st.cacheEvict.Add(1)
	}
}

// upstream request with failover over the metad HTTP list.
func (c *chunkCache) do(method, path string, body []byte, hdr http.Header) (*http.Response, []byte, error) {
	var lastErr error
	skipped := 0 // upstreams that answered 404 (not failures: keep the preference)
	for try := 0; try < 2*len(c.ups); try++ {
		c.mu.Lock()
		base := c.ups[(c.pref+try)%len(c.ups)]
		c.mu.Unlock()
		var rd io.Reader
		if body != nil {
			rd = bytes.NewReader(body)
		}
		req, _ := http.NewRequest(method, base+path, rd)
		for k, vs := range hdr {
			for _, v := range vs {
				req.Header.Add(k, v)
			}
		}
		resp, err := c.hc.Do(req)
		if err == nil && resp.StatusCode == http.StatusNotFound && method == "GET" && try < len(c.ups)-1 {
			// chunks live on the metad that took the PUT (and its peer):
			// another upstream may have it, so a 404 is final only after
			// every upstream said so
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			lastErr = fmt.Errorf("%s %s: HTTP 404", method, path)
			skipped++
			continue
		}
		if err == nil && resp.StatusCode < 500 {
			b, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err == nil {
				if try > skipped {
					c.mu.Lock()
					c.pref = (c.pref + try) % len(c.ups)
					c.mu.Unlock()
				}
				return resp, b, nil
			}
			lastErr = err
		} else if err == nil {
			b, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			lastErr = fmt.Errorf("%s %s: HTTP %d: %s", method, path, resp.StatusCode, bytes.TrimSpace(b))
		} else {
			lastErr = err
		}
		time.Sleep(time.Duration(try+1) * 20 * time.Millisecond)
	}
	return nil, nil, lastErr
}

// orgQuery passes a chunk request's org (?o=, the store metad keeps the
// volume's chunks in) on to metad.
func orgQuery(r *http.Request) string {
	if o := r.URL.Query().Get("o"); o != "" {
		return "?o=" + url.QueryEscape(o)
	}
	return ""
}

// fetch: one upstream GET per sha (and org) at a time.
func (c *chunkCache) fetch(org, sha, q string) ([]byte, int, error) {
	fk := chunkCacheKey(org, sha)
	c.mu.Lock()
	if f := c.flight[fk]; f != nil {
		c.mu.Unlock()
		c.s.st.cacheCoalesced.Add(1)
		<-f.done
		return f.data, f.code, f.err
	}
	f := &cfetch{done: make(chan struct{})}
	c.flight[fk] = f
	c.mu.Unlock()
	resp, b, err := c.do("GET", "/chunk/"+sha+q, nil, nil)
	f.err = err
	if err == nil {
		f.code = resp.StatusCode
		if f.code == 200 {
			// stored form (bare or codec envelope), named by the sha of the raw bytes
			if _, verr := dedupe.Verify(sha, b); verr != nil {
				f.code, f.err = 502, fmt.Errorf("chunk %s: %v (from metad)", sha, verr)
			} else {
				f.data = b
				c.s.st.upFetchBytes.Add(int64(len(b)))
				c.put(org, sha, b)
			}
		}
	}
	c.mu.Lock()
	delete(c.flight, fk)
	c.mu.Unlock()
	close(f.done)
	return f.data, f.code, f.err
}

func (c *chunkCache) handler() http.Handler {
	mux := http.NewServeMux()
	st := &c.s.st
	mux.HandleFunc("GET /chunk/{sha}", func(w http.ResponseWriter, r *http.Request) {
		sha := r.PathValue("sha")
		org := r.URL.Query().Get("o")
		if !validSha(sha) || !validOrg(org) {
			http.Error(w, "bad sha or org", 400)
			return
		}
		b := c.get(org, sha)
		if b != nil {
			st.cacheHits.Add(1)
		} else {
			st.cacheMisses.Add(1)
			var code int
			var err error
			b, code, err = c.fetch(org, sha, orgQuery(r))
			if err != nil {
				http.Error(w, err.Error(), 503)
				return
			}
			if code != 200 {
				http.Error(w, "not found", code)
				return
			}
		}
		st.cacheServedBytes.Add(int64(len(b)))
		w.Header().Set(codecHeader, "1") // the body is the stored form; the guest decodes and verifies
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", fmt.Sprint(len(b)))
		w.Write(b)
	})
	mux.HandleFunc("HEAD /chunk/{sha}", func(w http.ResponseWriter, r *http.Request) {
		sha := r.PathValue("sha")
		org := r.URL.Query().Get("o")
		if !validOrg(org) {
			http.Error(w, "bad org", 400)
			return
		}
		if validSha(sha) && c.has(org, sha) {
			w.WriteHeader(200)
			return
		}
		resp, _, err := c.do("HEAD", "/chunk/"+sha+orgQuery(r), nil, nil)
		if err != nil {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(resp.StatusCode)
	})
	mux.HandleFunc("PUT /chunk/{sha}", func(w http.ResponseWriter, r *http.Request) {
		sha := r.PathValue("sha")
		org := r.URL.Query().Get("o")
		if !validSha(sha) || !validOrg(org) {
			http.Error(w, "bad sha or org", 400)
			return
		}
		b, err := io.ReadAll(io.LimitReader(r.Body, dedupe.MaxStored+1))
		if err != nil || len(b) > dedupe.MaxStored {
			http.Error(w, "bad chunk", 400)
			return
		}
		if raw, err := dedupe.Verify(sha, b); err != nil || len(raw) > wire2.ChunkSize {
			http.Error(w, "bad chunk", 400)
			return
		}
		var hdr http.Header
		if v := r.Header.Get(codecHeader); v != "" {
			hdr = http.Header{codecHeader: {v}} // already encoded by the guest: metad stores it as sent
		}
		resp, rb, err := c.do("PUT", "/chunk/"+sha+orgQuery(r), b, hdr)
		if err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		if d := resp.Header.Get("X-Sfs-Durability"); d != "" {
			w.Header().Set("X-Sfs-Durability", d)
		}
		if resp.StatusCode/100 == 2 {
			st.chunkPuts.Add(1)
			c.put(org, sha, b) // bare or enveloped: either is a valid stored form
		}
		w.WriteHeader(resp.StatusCode)
		w.Write(rb)
	})
	mux.HandleFunc("POST /chunks/missing", func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 64<<20))
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		resp, rb, err := c.do("POST", "/chunks/missing"+orgQuery(r), body, http.Header{"Content-Type": {"application/json"}})
		if err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(resp.StatusCode)
		w.Write(rb)
	})
	return mux
}

func (c *chunkCache) stats() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return map[string]any{"entries": c.lru.Len(), "bytes": c.bytes, "max": c.max}
}
