package volgw

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// GrantPurpose binds a gateway grant (contract 14).
const GrantPurpose = "platinum.vol.gateway.v1"

const (
	maxGrantLifetime = 60 * time.Second
	grantClockSkew   = 5 * time.Second
)

var grantKeyID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`)

// GrantClaims is the signed payload of X-Pt-Vol-Grant.
type GrantClaims struct {
	Version  int      `json:"v"`
	Purpose  string   `json:"purpose,omitempty"`
	HostID   string   `json:"host_id"`
	OrgID    string   `json:"org_id"`
	VolumeID string   `json:"volume_id"`
	Ops      []string `json:"ops"`
	Issued   int64    `json:"iat"`
	Expires  int64    `json:"exp"`
}

func (c GrantClaims) allows(op string) bool {
	for _, o := range c.Ops {
		if o == op {
			return true
		}
	}
	return false
}

// GrantVerifier checks gateway grants: "v1.<kid>.<b64url claims>.<b64url
// sig>", Ed25519 over purpose NUL kid NUL claims, with the same key ring as
// the regional cache grants.
type GrantVerifier struct {
	mu     sync.RWMutex
	keys   map[string]ed25519.PublicKey
	hostID string
	now    func() time.Time
}

// NewGrantVerifier trusts the given keys (kid -> 32-byte public key) for
// grants addressed to hostID.
func NewGrantVerifier(keys map[string][]byte, hostID string) (*GrantVerifier, error) {
	v := &GrantVerifier{hostID: hostID, now: time.Now}
	if err := v.SetKeys(keys); err != nil {
		return nil, err
	}
	return v, nil
}

// SetKeys replaces the trusted keys (key rotation).
func (v *GrantVerifier) SetKeys(keys map[string][]byte) error {
	if len(keys) == 0 || len(keys) > 5 {
		return errors.New("volgw: grant keyring must hold 1 to 5 keys")
	}
	m := make(map[string]ed25519.PublicKey, len(keys))
	for kid, k := range keys {
		if !grantKeyID.MatchString(kid) || len(k) != ed25519.PublicKeySize {
			return errors.New("volgw: bad grant key")
		}
		m[kid] = append(ed25519.PublicKey(nil), k...)
	}
	v.mu.Lock()
	v.keys = m
	v.mu.Unlock()
	return nil
}

// Verify checks a token and returns its claims.
func (v *GrantVerifier) Verify(token string) (GrantClaims, error) {
	var c GrantClaims
	if len(token) > 4096 {
		return c, errors.New("grant too long")
	}
	parts := strings.Split(token, ".")
	if len(parts) != 4 || parts[0] != "v1" || !grantKeyID.MatchString(parts[1]) {
		return c, errors.New("bad grant format")
	}
	v.mu.RLock()
	key, ok := v.keys[parts[1]]
	v.mu.RUnlock()
	if !ok {
		return c, errors.New("unknown grant key")
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || base64.RawURLEncoding.EncodeToString(raw) != parts[2] {
		return c, errors.New("bad grant claims")
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[3])
	if err != nil || len(sig) != ed25519.SignatureSize {
		return c, errors.New("bad grant signature")
	}
	if !ed25519.Verify(key, []byte(GrantPurpose+"\x00"+parts[1]+"\x00"+parts[2]), sig) {
		return c, errors.New("grant signature does not verify")
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		return GrantClaims{}, fmt.Errorf("bad grant claims: %w", err)
	}
	now := v.now().Unix()
	switch {
	case c.Version != 1 || (c.Purpose != "" && c.Purpose != GrantPurpose):
		return GrantClaims{}, errors.New("grant version or purpose mismatch")
	case c.HostID != v.hostID || c.OrgID == "" || c.VolumeID == "":
		return GrantClaims{}, errors.New("grant is for another host")
	case c.Expires <= c.Issued || time.Duration(c.Expires-c.Issued)*time.Second > maxGrantLifetime:
		return GrantClaims{}, errors.New("grant lifetime invalid")
	case c.Issued > now+int64(grantClockSkew/time.Second) || c.Expires <= now:
		return GrantClaims{}, errors.New("grant expired")
	}
	return c, nil
}

// ---- handler ----

// Handler serves /v1/vol-gw/*. The caller mounts it behind the :18048
// listener's TLS, mTLS and bearer checks; every request must also carry a
// grant for exactly the org and volume it names.
//
//	GET  ls|stat|read ?commit&image&index&size&path[&recursive&limit&cursor]
//	GET  health                      Health (the volume's lock and upload plans)
//	GET  diff ?from&fromImage&fromIndex&fromSize&to&toImage&toIndex&toSize[&path&limit&cursor]
//	PUT  write?base&baseImage&baseIndex&baseSize&commitId&path&overwrite&mode
//	POST mutate                      MutateReq
//	POST uploads                     PlanReq
//	PUT  uploads/<id>/blocks/<sha>
//	POST uploads/<id>/commit         UploadCommitReq
//	DELETE uploads/<id>
//
// The org and volume come from the grant. JSON is camelCase like every
// host payload; the CP maps it onto the public snake_case shapes.
func (g *Gateway) Handler() http.Handler {
	return http.HandlerFunc(g.serveHTTP)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	var ae *Error
	if !errors.As(err, &ae) {
		st := statusOf(err)
		code := "internal"
		if st == http.StatusServiceUnavailable {
			code = "unavailable"
		}
		ae = &Error{Status: st, Code: code, Msg: err.Error()}
	}
	body := map[string]any{"error": ae.Msg, "code": ae.Code}
	for k, v := range ae.Extra {
		body[k] = v
	}
	writeJSON(w, ae.Status, body)
}

// authorize verifies the grant and returns the org and volume it covers. The
// grant is the authority: a request may repeat org/volume, but they must match.
func (g *Gateway) authorize(r *http.Request, org, vol, op string) (string, string, error) {
	gv := g.grants.Load()
	if gv == nil {
		return "", "", apiErr(403, "forbidden", "volume gateway grants are not configured on this host", nil)
	}
	c, err := gv.Verify(r.Header.Get("X-Pt-Vol-Grant"))
	if err != nil {
		return "", "", apiErr(403, "forbidden", err.Error(), nil)
	}
	if (org != "" && c.OrgID != org) || (vol != "" && c.VolumeID != vol) || !c.allows(op) {
		return "", "", apiErr(403, "forbidden", "grant does not cover this request", nil)
	}
	return c.OrgID, c.VolumeID, nil
}

func truthy(v string) bool { return v == "1" || v == "true" }

// parseMode takes a decimal mode (420) or an octal one with a leading 0 ("0644").
func parseMode(v string) (uint32, error) {
	base := 10
	if len(v) > 1 && v[0] == '0' {
		base = 8
	}
	m, err := strconv.ParseUint(v, base, 32)
	return uploadMode(uint32(m)), err
}

// refFromQuery reads a CommitRef: the id from idKey, the shas and size from
// idKey+"Image", idKey+"Index", idKey+"Size" (for reads idKey "commit" uses
// plain "image", "index", "size").
func refFromQuery(q map[string][]string, idKey string) (volimg.CommitRef, error) {
	get := func(k ...string) string {
		for _, key := range k {
			if v := q[key]; len(v) > 0 && v[0] != "" {
				return v[0]
			}
		}
		return ""
	}
	pre := idKey
	if idKey == "commit" {
		pre = ""
	}
	field := func(name string) string {
		if pre == "" {
			return get(strings.ToLower(name))
		}
		return get(pre+name, pre+"_"+strings.ToLower(name))
	}
	ref := volimg.CommitRef{CommitID: get(idKey), ImageSha: field("Image"), IndexSha: field("Index")}
	if s := field("Size"); s != "" {
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return ref, badRequest("bad size")
		}
		ref.SizeBytes = n
	}
	if !volimg.ValidCommitID(ref.CommitID) {
		return ref, badRequest("a valid commit id is required")
	}
	return ref, nil
}

func (g *Gateway) serveHTTP(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/v1/vol-gw/")
	q := r.URL.Query()
	org, vol := q.Get("org"), q.Get("volume")
	ctx := r.Context()
	var err error
	switch {
	case r.Method == http.MethodGet && (rest == "ls" || rest == "stat" || rest == "read" || rest == "pieces"):
		if org, vol, err = g.authorize(r, org, vol, "read"); err != nil {
			break
		}
		var ref volimg.CommitRef
		if ref, err = refFromQuery(q, "commit"); err != nil {
			break
		}
		var p string
		if p, err = volimg.CleanPath(q.Get("path")); err != nil {
			err = badRequest(err.Error())
			break
		}
		w.Header().Set("X-Pt-Commit", ref.CommitID)
		switch rest {
		case "ls":
			limit, _ := strconv.Atoi(q.Get("limit"))
			var res *ListResult
			if res, err = g.List(ctx, org, vol, ref, p, truthy(q.Get("recursive")), limit, q.Get("cursor")); err == nil {
				writeJSON(w, 200, res)
				return
			}
		case "stat":
			var res *Stat
			if res, err = g.Stat(ctx, org, vol, ref, p); err == nil {
				writeJSON(w, 200, res)
				return
			}
		case "read":
			err = g.serveRead(w, r, org, vol, ref, p)
			if err == nil {
				return
			}
		case "pieces":
			var res *PiecesResult
			if res, err = g.Pieces(ctx, org, vol, ref, p); err == nil {
				writeJSON(w, 200, res)
				return
			}
		}
	case r.Method == http.MethodGet && rest == "health":
		// The volume's lock and its upload plans here, for GET
		// /v1/volumes/:v/health. Takes no lock: a stuck volume still answers.
		if org, vol, err = g.authorize(r, org, vol, "read"); err != nil {
			break
		}
		writeJSON(w, 200, g.Health(org, vol))
		return
	case r.Method == http.MethodGet && rest == "diff":
		if org, vol, err = g.authorize(r, org, vol, "read"); err != nil {
			break
		}
		var from, to volimg.CommitRef
		if from, err = refFromQuery(q, "from"); err != nil {
			break
		}
		if to, err = refFromQuery(q, "to"); err != nil {
			break
		}
		var p string
		if p, err = volimg.CleanPath(q.Get("path")); err != nil {
			err = badRequest(err.Error())
			break
		}
		limit, _ := strconv.Atoi(q.Get("limit"))
		var res *DiffResult
		if res, err = g.Diff(ctx, org, vol, from, to, p, limit, q.Get("cursor"), q.Get("conversion") == "1"); err == nil {
			writeJSON(w, 200, res)
			return
		}
	case r.Method == http.MethodPut && rest == "write":
		if org, vol, err = g.authorize(r, org, vol, "write"); err != nil {
			break
		}
		var base volimg.CommitRef
		if base, err = refFromQuery(q, "base"); err != nil {
			break
		}
		var p string
		if p, err = volimg.CleanPath(q.Get("path")); err != nil {
			err = badRequest(err.Error())
			break
		}
		mode := uint32(0o644)
		if m := q.Get("mode"); m != "" {
			if mode, err = parseMode(m); err != nil {
				err = badRequest("bad mode")
				break
			}
		}
		commitID := q.Get("commitId")
		if commitID == "" {
			commitID = q.Get("commit")
		}
		if commitID != "" && !volimg.ValidCommitID(commitID) {
			err = badRequest("invalid commit id")
			break
		}
		var res *WriteResult
		res, err = g.Write(ctx, WriteReq{Org: org, Volume: vol, Base: base, CommitID: commitID, Path: p,
			Overwrite: q.Get("overwrite") == "" || truthy(q.Get("overwrite")), Mode: mode}, r.Body)
		if err == nil {
			writeJSON(w, 201, res)
			return
		}
	case r.Method == http.MethodPost && rest == "mutate":
		var req MutateReq
		if err = decodeBody(r, &req); err != nil {
			break
		}
		if req.Org, req.Volume, err = g.authorize(r, req.Org, req.Volume, "write"); err != nil {
			break
		}
		if (req.Base.CommitID != "" && !volimg.ValidCommitID(req.Base.CommitID)) || (req.CommitID != "" && !volimg.ValidCommitID(req.CommitID)) {
			err = badRequest("invalid commit id")
			break
		}
		var res *CommitOut
		if res, err = g.Mutate(ctx, req); err == nil {
			writeJSON(w, 200, res)
			return
		}
	case r.Method == http.MethodPost && rest == "uploads":
		var req PlanReq
		if err = decodeBodyMax(r, &req, maxPlanBody); err != nil {
			break
		}
		if req.Org, req.Volume, err = g.authorize(r, req.Org, req.Volume, "write"); err != nil {
			break
		}
		if (req.Base.CommitID != "" && !volimg.ValidCommitID(req.Base.CommitID)) || (req.CommitID != "" && !volimg.ValidCommitID(req.CommitID)) {
			err = badRequest("invalid commit id")
			break
		}
		var res *PlanResp
		if res, err = g.UploadPlan(ctx, req); err == nil {
			writeJSON(w, 200, res)
			return
		}
	case strings.HasPrefix(rest, "uploads/"):
		parts := strings.Split(strings.TrimPrefix(rest, "uploads/"), "/")
		switch {
		case r.Method == http.MethodPut && len(parts) == 3 && parts[1] == "blocks":
			if org, vol, err = g.authorize(r, org, vol, "write"); err != nil {
				break
			}
			if err = g.UploadBlock(ctx, org, vol, parts[0], parts[2], r.Header.Get("X-Pt-Block-Codec"), r.Body); err == nil {
				w.WriteHeader(http.StatusNoContent)
				return
			}
		case r.Method == http.MethodDelete && len(parts) == 1:
			if org, vol, err = g.authorize(r, org, vol, "write"); err != nil {
				break
			}
			var res *UploadCancelResult
			if res, err = g.UploadCancel(parts[0], org, vol); err == nil {
				writeJSON(w, 200, res)
				return
			}
		case r.Method == http.MethodPost && len(parts) == 2 && parts[1] == "commit":
			var req UploadCommitReq
			if err = decodeBody(r, &req); err != nil {
				break
			}
			if req.Org, req.Volume, err = g.authorize(r, req.Org, req.Volume, "write"); err != nil {
				break
			}
			if req.CommitID != "" && !volimg.ValidCommitID(req.CommitID) {
				err = badRequest("invalid commit id")
				break
			}
			var res *UploadCommitResult
			if res, err = g.UploadCommit(ctx, parts[0], req); err == nil {
				writeJSON(w, 200, res)
				return
			}
		default:
			err = apiErr(404, "not_found", "no such gateway route", nil)
		}
	default:
		err = apiErr(404, "not_found", "no such gateway route", nil)
	}
	writeErr(w, err)
}

func decodeBody(r *http.Request, v any) error { return decodeBodyMax(r, v, 256<<20) }

// decodeBodyMax decodes a JSON body of at most max bytes; a longer one is
// refused rather than cut short.
func decodeBodyMax(r *http.Request, v any, max int64) error {
	lr := &io.LimitedReader{R: r.Body, N: max + 1}
	dec := json.NewDecoder(lr)
	if err := dec.Decode(v); err != nil {
		if lr.N <= 0 {
			return apiErr(413, "payload_too_large", fmt.Sprintf("the request body is over %d bytes", max), nil)
		}
		return badRequest("bad JSON body: " + jsonErrText(err))
	}
	return nil
}

// jsonErrText describes a decode failure by the JSON field it hit, never by
// the Go type behind it (the raw error names internal struct fields).
func jsonErrText(err error) string {
	var te *json.UnmarshalTypeError
	if errors.As(err, &te) {
		if te.Field != "" {
			return fmt.Sprintf("%s: a JSON %s is the wrong type or out of range", te.Field, te.Value)
		}
		return fmt.Sprintf("a JSON %s is the wrong type or out of range", te.Value)
	}
	var se *json.SyntaxError
	if errors.As(err, &se) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) {
		return "not valid JSON"
	}
	return "not a valid request"
}

// serveRead answers a (possibly ranged) content read.
func (g *Gateway) serveRead(w http.ResponseWriter, r *http.Request, org, vol string, ref volimg.CommitRef, p string) error {
	ctx := r.Context()
	e, err := g.Lookup(ctx, org, vol, ref, p)
	if err != nil {
		return err
	}
	img, err := volimg.LoadImage(ctx, g.cfg.Store, org, vol, ref)
	if err != nil {
		return err
	}
	if err := g.contentRefusal(ctx, org, img, e); err != nil { // before the 200, not after it
		return err
	}
	size := int64(e.Size)
	off, n := int64(0), size
	status := http.StatusOK
	if rh := r.Header.Get("Range"); rh != "" {
		o, l, ok := parseRange(rh, size)
		if !ok {
			w.Header().Set("Content-Range", "bytes */"+strconv.FormatInt(size, 10))
			return apiErr(416, "range_not_satisfiable", "range not satisfiable", map[string]any{"size": size})
		}
		off, n = o, l
		status = http.StatusPartialContent
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", off, off+n-1, size))
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(n, 10))
	w.Header().Set("ETag", `"`+volimg.VidString(e.Vid)+`"`)
	w.Header().Set("Accept-Ranges", "bytes")
	w.WriteHeader(status)
	if err := g.Read(ctx, org, img, e, off, n, w); err != nil {
		// The 200 and its Content-Length are gone: abort the connection
		// (HTTP/2: reset the stream) so the reader sees a failed body, not
		// one that merely ended.
		g.cfg.Logf("[volgw] read %s/%s %s: aborting the response: %v", org, vol, p, err)
		panic(http.ErrAbortHandler)
	}
	return nil
}

// parseRange handles one "bytes=a-b", "bytes=a-" or "bytes=-n".
func parseRange(h string, size int64) (int64, int64, bool) {
	spec, ok := strings.CutPrefix(h, "bytes=")
	if !ok || strings.Contains(spec, ",") {
		return 0, 0, false
	}
	a, b, ok := strings.Cut(spec, "-")
	if !ok {
		return 0, 0, false
	}
	if a == "" {
		n, err := strconv.ParseInt(b, 10, 64)
		if err != nil || n <= 0 {
			return 0, 0, false
		}
		n = min(n, size)
		return size - n, n, size > 0
	}
	start, err := strconv.ParseInt(a, 10, 64)
	if err != nil || start < 0 || start >= size {
		return 0, 0, false
	}
	end := size - 1
	if b != "" {
		e, err := strconv.ParseInt(b, 10, 64)
		if err != nil || e < start {
			return 0, 0, false
		}
		end = min(e, size-1)
	}
	return start, end - start + 1, true
}
