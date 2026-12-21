package s3

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/signer"
)

const (
	fbBucket = "move-bucket"
	fbAK     = "FALLBACKAK"
	fbSK     = "fallback-secret"
	fbRegion = "us-east-1"
)

// fakeStore is one provider: objects by key, and every request it saw.
type fakeStore struct {
	t       *testing.T
	name    string
	objects map[string]string
	status  map[string]int // forced status for a key (e.g. 403)
	// verify, when set, checks the SigV4 signature against these credentials.
	verifyAK, verifySK, verifyRegion string

	mu       sync.Mutex
	requests []string
	badSigs  []string
}

func (f *fakeStore) seen() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.requests...)
}

func (f *fakeStore) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.requests = append(f.requests, r.Method+" "+r.URL.RequestURI())
	f.mu.Unlock()
	if f.verifyAK != "" {
		if err := verifySigV4(r, f.verifyAK, f.verifySK, f.verifyRegion); err != nil {
			f.mu.Lock()
			f.badSigs = append(f.badSigs, err.Error())
			f.mu.Unlock()
			w.WriteHeader(http.StatusForbidden)
			fmt.Fprintf(w, `<Error><Code>SignatureDoesNotMatch</Code><Message>%s</Message></Error>`, err)
			return
		}
	}
	q := r.URL.Query()
	if r.Method == http.MethodGet && q.Get("list-type") == "2" {
		if q.Get("prefix") == "gone/" {
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `<Error><Code>NoSuchBucket</Code></Error>`)
			return
		}
		w.Header().Set("Content-Type", "application/xml")
		fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>%s</Name><KeyCount>0</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>`, fbBucket)
		return
	}
	key := strings.TrimPrefix(r.URL.Path, "/"+fbBucket+"/")
	switch r.Method {
	case http.MethodPut:
		w.Header().Set("ETag", `"put"`)
		return
	case http.MethodDelete:
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if st, ok := f.status[key]; ok {
		w.WriteHeader(st)
		if r.Method == http.MethodGet {
			fmt.Fprintf(w, `<Error><Code>AccessDenied</Code><Key>%s</Key></Error>`, key)
		}
		return
	}
	body, ok := f.objects[key]
	if !ok || q.Get("versionId") != "" {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(http.StatusNotFound)
		if r.Method == http.MethodGet {
			fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>%s</Key><From>%s</From></Error>`, key, f.name)
		}
		return
	}
	w.Header().Set("ETag", `"`+f.name+`-etag"`)
	w.Header().Set("Last-Modified", time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC).Format(http.TimeFormat))
	w.Header().Set("Content-Type", "application/octet-stream")
	if rg := r.Header.Get("Range"); rg != "" {
		var a, b int
		if _, err := fmt.Sscanf(rg, "bytes=%d-%d", &a, &b); err != nil || a > b || b >= len(body) {
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", a, b, len(body)))
		w.Header().Set("Content-Length", fmt.Sprint(b-a+1))
		w.WriteHeader(http.StatusPartialContent)
		if r.Method == http.MethodGet {
			io.WriteString(w, body[a:b+1])
		}
		return
	}
	w.Header().Set("Content-Length", fmt.Sprint(len(body)))
	if r.Method == http.MethodGet {
		io.WriteString(w, body)
	}
}

// verifySigV4 checks a header-signed request the way S3 does: rebuild the
// canonical request from what arrived and compare signatures.
func verifySigV4(r *http.Request, ak, sk, region string) error {
	auth := r.Header.Get("Authorization")
	const algo = "AWS4-HMAC-SHA256 "
	if !strings.HasPrefix(auth, algo) {
		return fmt.Errorf("not sigv4: %q", auth)
	}
	parts := map[string]string{}
	for _, p := range strings.Split(strings.TrimPrefix(auth, algo), ",") {
		k, v, _ := strings.Cut(strings.TrimSpace(p), "=")
		parts[k] = v
	}
	cred := strings.Split(parts["Credential"], "/")
	if len(cred) != 5 || cred[0] != ak || cred[2] != region || cred[3] != "s3" {
		return fmt.Errorf("credential scope %q, want key %s region %s", parts["Credential"], ak, region)
	}
	date := r.Header.Get("X-Amz-Date")
	if len(date) < 8 || date[:8] != cred[1] {
		return fmt.Errorf("x-amz-date %q does not match scope %q", date, cred[1])
	}
	signed := strings.Split(parts["SignedHeaders"], ";")
	if !sort.StringsAreSorted(signed) {
		return fmt.Errorf("signed headers not sorted: %v", signed)
	}
	var ch strings.Builder
	for _, h := range signed {
		v := strings.Join(r.Header.Values(h), ",")
		if h == "host" {
			v = r.Host
		}
		ch.WriteString(h + ":" + strings.TrimSpace(v) + "\n")
	}
	canonical := strings.Join([]string{r.Method, r.URL.EscapedPath(), r.URL.RawQuery, ch.String(), parts["SignedHeaders"], r.Header.Get("X-Amz-Content-Sha256")}, "\n")
	sum := sha256.Sum256([]byte(canonical))
	scope := strings.Join(cred[1:], "/")
	sts := "AWS4-HMAC-SHA256\n" + date + "\n" + scope + "\n" + hex.EncodeToString(sum[:])
	mac := func(key []byte, s string) []byte {
		h := hmac.New(sha256.New, key)
		h.Write([]byte(s))
		return h.Sum(nil)
	}
	k := mac(mac(mac(mac([]byte("AWS4"+sk), cred[1]), region), "s3"), "aws4_request")
	if want := hex.EncodeToString(mac(k, sts)); want != parts["Signature"] {
		return fmt.Errorf("signature mismatch for %s %s", r.Method, r.URL.Path)
	}
	return nil
}

// pair starts a primary and a fallback store and a client on the primary
// with the fallback configured (unless off).
func pair(t *testing.T, off bool) (*Client, *fakeStore, *fakeStore) {
	t.Helper()
	prim := &fakeStore{t: t, name: "primary", objects: map[string]string{
		"prod/both.json": "primary-body",
	}, status: map[string]int{"prod/denied": http.StatusForbidden}}
	fb := &fakeStore{t: t, name: "fallback", objects: map[string]string{
		"prod/both.json":    "fallback-body",
		"prod/only-fb.json": "only-on-the-old-store",
		"prod/denied":       "fallback-has-it",
	}, status: map[string]int{}, verifyAK: fbAK, verifySK: fbSK, verifyRegion: fbRegion}
	ps := httptest.NewServer(http.HandlerFunc(prim.serve))
	fs := httptest.NewServer(http.HandlerFunc(fb.serve))
	t.Cleanup(ps.Close)
	t.Cleanup(fs.Close)
	cfg := Config{Endpoint: ps.URL, Region: "us-east-va", Bucket: fbBucket, AccessKey: "PRIMARYAK", SecretKey: "primary-secret"}
	if !off {
		cfg.Fallback = FallbackConfig{Endpoint: fs.URL, Region: fbRegion, AccessKey: fbAK, SecretKey: fbSK}
	}
	c, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return c, prim, fb
}

func readAll(t *testing.T, c *Client, key string, opts minio.GetObjectOptions) (string, error) {
	t.Helper()
	o, err := c.Mc().GetObject(context.Background(), fbBucket, key, opts)
	if err != nil {
		return "", err
	}
	defer o.Close()
	b, err := io.ReadAll(o)
	return string(b), err
}

func TestFallbackAnswersAReadThePrimary404s(t *testing.T) {
	c, _, fb := pair(t, false)
	before := FallbackHits()

	got, err := readAll(t, c, "prod/only-fb.json", minio.GetObjectOptions{})
	if err != nil || got != "only-on-the-old-store" {
		t.Fatalf("GET of an object only the fallback holds = %q, %v; want its body", got, err)
	}
	st, err := c.Mc().StatObject(context.Background(), fbBucket, "prod/only-fb.json", minio.StatObjectOptions{})
	if err != nil || st.ETag != "fallback-etag" || st.Size != int64(len("only-on-the-old-store")) {
		t.Fatalf("HEAD = %+v, %v; want the fallback's ETag and size", st, err)
	}
	if d := FallbackHits() - before; d < 2 {
		t.Fatalf("FallbackHits moved by %d, want >= 2", d)
	}
	if len(fb.badSigs) > 0 {
		t.Fatalf("fallback rejected signatures: %v", fb.badSigs)
	}
}

func TestFallbackForwardsRangeSigned(t *testing.T) {
	c, _, fb := pair(t, false)
	opts := minio.GetObjectOptions{}
	if err := opts.SetRange(3, 6); err != nil {
		t.Fatal(err)
	}
	got, err := readAll(t, c, "prod/only-fb.json", opts)
	if err != nil || got != "y-on" {
		t.Fatalf("ranged GET = %q, %v; want %q", got, err, "y-on")
	}
	if len(fb.badSigs) > 0 {
		t.Fatalf("fallback rejected signatures: %v", fb.badSigs)
	}
}

func TestFallbackNotAskedWhenThePrimaryHasIt(t *testing.T) {
	c, _, fb := pair(t, false)
	got, err := readAll(t, c, "prod/both.json", minio.GetObjectOptions{})
	if err != nil || got != "primary-body" {
		t.Fatalf("GET = %q, %v; want the primary's copy", got, err)
	}
	if s := fb.seen(); len(s) != 0 {
		t.Fatalf("fallback was asked %v", s)
	}
}

func TestFallbackMissKeepsThePrimary404(t *testing.T) {
	c, _, fb := pair(t, false)
	before := FallbackHits()
	_, err := c.Mc().StatObject(context.Background(), fbBucket, "prod/nowhere", minio.StatObjectOptions{})
	if code := minio.ToErrorResponse(err).Code; code != "NoSuchKey" {
		t.Fatalf("HEAD absent from both: code %q (%v), want NoSuchKey", code, err)
	}
	_, err = readAll(t, c, "prod/nowhere", minio.GetObjectOptions{})
	er := minio.ToErrorResponse(err)
	if er.Code != "NoSuchKey" {
		t.Fatalf("GET absent from both: code %q (%v), want NoSuchKey", er.Code, err)
	}
	if d := FallbackHits() - before; d != 0 {
		t.Fatalf("FallbackHits moved by %d on a miss", d)
	}
	if n := len(fb.seen()); n != 2 {
		t.Fatalf("fallback asked %d times, want 2 (one HEAD, one GET)", n)
	}
}

func TestFallbackNeverForWritesListsSubresourcesOrErrors(t *testing.T) {
	c, prim, fb := pair(t, false)
	ctx := context.Background()
	if _, err := c.Mc().PutObject(ctx, fbBucket, "prod/new", strings.NewReader("x"), 1, minio.PutObjectOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := c.Mc().RemoveObject(ctx, fbBucket, "prod/new", minio.RemoveObjectOptions{}); err != nil {
		t.Fatal(err)
	}
	for o := range c.Mc().ListObjects(ctx, fbBucket, minio.ListObjectsOptions{Prefix: "gone/", Recursive: true}) {
		_ = o // the primary answers 404 NoSuchBucket: still not retried
	}
	// A query string (a subresource, here a version) is never retried.
	_, _ = readAll(t, c, "prod/only-fb.json", minio.GetObjectOptions{VersionID: "v1"})
	// A primary error other than 404 surfaces as it is.
	_, err := readAll(t, c, "prod/denied", minio.GetObjectOptions{})
	if code := minio.ToErrorResponse(err).Code; code != "AccessDenied" {
		t.Fatalf("403 on the primary came back as %q (%v)", code, err)
	}
	if s := fb.seen(); len(s) != 0 {
		t.Fatalf("fallback was asked %v; primary saw %v", s, prim.seen())
	}
}

func TestFallbackOffWithoutEnv(t *testing.T) {
	c, _, fb := pair(t, true)
	_, err := readAll(t, c, "prod/only-fb.json", minio.GetObjectOptions{})
	if code := minio.ToErrorResponse(err).Code; code != "NoSuchKey" {
		t.Fatalf("without a fallback: code %q (%v), want NoSuchKey", code, err)
	}
	if s := fb.seen(); len(s) != 0 {
		t.Fatalf("fallback was asked %v", s)
	}
}

func TestFallbackBadConfigIsNotFatal(t *testing.T) {
	cfg := Config{Endpoint: "s3.us-east-va.example", Bucket: "b", AccessKey: "ak", SecretKey: "sk",
		Fallback: FallbackConfig{Endpoint: "https://s3.example/with/a/path", AccessKey: "a", SecretKey: "s"}}
	c, err := New(cfg)
	if err != nil {
		t.Fatalf("a bad fallback turned S3 off: %v", err)
	}
	if c == nil || c.Mc() == nil {
		t.Fatal("no client")
	}
	cfg.Fallback.Endpoint = "s3.us-east-va.example" // the primary itself
	if _, err := New(cfg); err != nil {
		t.Fatalf("fallback == primary turned S3 off: %v", err)
	}
	// And a refused fallback is really off: the read is today's NoSuchKey.
	_, _, fb := pair(t, true)
	prim, _, _ := pair(t, true)
	bad := Config{Endpoint: prim.cfg.Endpoint, Region: "us-east-va", Bucket: fbBucket, AccessKey: "PRIMARYAK", SecretKey: "primary-secret",
		Fallback: FallbackConfig{Endpoint: prim.cfg.Endpoint + "/with/a/path", AccessKey: fbAK, SecretKey: fbSK}}
	c2, err := New(bad)
	if err != nil {
		t.Fatal(err)
	}
	_, err = readAll(t, c2, "prod/only-fb.json", minio.GetObjectOptions{})
	if code := minio.ToErrorResponse(err).Code; code != "NoSuchKey" {
		t.Fatalf("with a refused fallback: code %q (%v), want NoSuchKey", code, err)
	}
	if s := fb.seen(); len(s) != 0 {
		t.Fatalf("a refused fallback was asked: %v", s)
	}
}

func TestFallbackObjectPath(t *testing.T) {
	ft := &fallbackTransport{bucket: "bkt", primaryHost: "s3.new.example"}
	mk := func(method, raw string) *http.Request {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		return &http.Request{Method: method, URL: u, Header: http.Header{}}
	}
	cases := []struct {
		method, url string
		want        string
	}{
		{"GET", "https://s3.new.example/bkt/prod/k.json", "/bkt/prod/k.json"},
		{"HEAD", "https://s3.new.example/bkt/prod/k.json", "/bkt/prod/k.json"},
		{"GET", "https://bkt.s3.new.example/prod/k.json", "/bkt/prod/k.json"},
		{"GET", "https://s3.new.example/bkt/", ""},                       // the bucket itself
		{"GET", "https://s3.new.example/bkt/?list-type=2&prefix=p/", ""}, // LIST
		{"GET", "https://s3.new.example/bkt/k?uploadId=1", ""},           // multipart
		{"GET", "https://s3.new.example/other/k", ""},                    // another bucket
		{"GET", "https://elsewhere.example/bkt/k", ""},                   // another endpoint
		{"PUT", "https://s3.new.example/bkt/k", ""},
		{"DELETE", "https://s3.new.example/bkt/k", ""},
		{"POST", "https://s3.new.example/bkt/?delete", ""},
	}
	for _, tc := range cases {
		got, _, ok := ft.objectPath(mk(tc.method, tc.url))
		if (tc.want != "") != ok || got != tc.want {
			t.Errorf("%s %s: objectPath = %q, %v; want %q", tc.method, tc.url, got, ok, tc.want)
		}
	}
}

// The verifier the fake fallback uses must reject a wrong signature, or the
// tests above prove nothing about the re-signing.
func TestFallbackVerifierRejectsAWrongSecret(t *testing.T) {
	req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:9/"+fbBucket+"/prod/k", nil)
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	good := signer.SignV4(*req, fbAK, fbSK, "", fbRegion)
	good.Host = good.URL.Host
	if err := verifySigV4(good, fbAK, fbSK, fbRegion); err != nil {
		t.Fatalf("a correct signature was rejected: %v", err)
	}
	bad := signer.SignV4(*req.Clone(context.Background()), fbAK, "not-the-secret", "", fbRegion)
	bad.Host = bad.URL.Host
	if err := verifySigV4(bad, fbAK, fbSK, fbRegion); err == nil {
		t.Fatal("a signature made with the wrong secret was accepted")
	}
}

// A fallback that fails (403 here; a 503 or a dead endpoint likewise) must not
// read as NoSuchKey: snapshot fetch takes NoSuchKey as final, and the object
// may well be on the old store.
func TestFallbackFailureIsNotReportedAsAbsent(t *testing.T) {
	c, _, fb := pair(t, false)
	fb.status["prod/fb-broken"] = http.StatusForbidden
	_, err := c.Mc().StatObject(context.Background(), fbBucket, "prod/fb-broken", minio.StatObjectOptions{})
	if err == nil || minio.ToErrorResponse(err).Code == "NoSuchKey" {
		t.Fatalf("HEAD with a failing fallback: %v (code %q); want an error that is not NoSuchKey", err, minio.ToErrorResponse(err).Code)
	}
	_, err = readAll(t, c, "prod/fb-broken", minio.GetObjectOptions{})
	if code := minio.ToErrorResponse(err).Code; err == nil || code == "NoSuchKey" {
		t.Fatalf("GET with a failing fallback: %v (code %q); want an error that is not NoSuchKey", err, code)
	}
}

func TestFallbackUnreachableIsNotReportedAsAbsent(t *testing.T) {
	c, _, _ := pair(t, false)
	dead := httptest.NewServer(http.NotFoundHandler())
	deadURL := dead.URL
	dead.Close()
	cfg := Config{Endpoint: c.cfg.Endpoint, Region: c.cfg.Region, Bucket: fbBucket, AccessKey: "PRIMARYAK", SecretKey: "primary-secret",
		Fallback: FallbackConfig{Endpoint: deadURL, Region: fbRegion, AccessKey: fbAK, SecretKey: fbSK}}
	c2, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err = c2.Mc().StatObject(ctx, fbBucket, "prod/only-fb.json", minio.StatObjectOptions{})
	if err == nil || minio.ToErrorResponse(err).Code == "NoSuchKey" {
		t.Fatalf("HEAD with an unreachable fallback: %v (code %q); want an error that is not NoSuchKey", err, minio.ToErrorResponse(err).Code)
	}
}

// Keys with reserved characters survive the re-signing (path escaping is
// signed exactly as sent).
func TestFallbackSpecialKeys(t *testing.T) {
	c, _, fb := pair(t, false)
	for _, k := range []string{"prod/a b+c=d", "prod/\u00fc/x;y", "prod/q?x", "prod/%41", "prod/a//b", "prod/~!*'()"} {
		fb.objects[k] = "v"
		got, err := readAll(t, c, k, minio.GetObjectOptions{})
		if err != nil || got != "v" {
			t.Errorf("key %q: %q %v", k, got, err)
		}
	}
	if len(fb.badSigs) > 0 {
		t.Fatalf("fallback rejected signatures: %v", fb.badSigs)
	}
}

// With PT_S3_REGION empty minio learns the bucket's region from error
// answers. A failing fallback (here in another region, saying so in a header
// and in the body) must not teach it: every later PRIMARY request, writes
// included, stays signed for the primary's region.
func TestFallbackFailureDoesNotPoisonTheRegionCache(t *testing.T) {
	var mu sync.Mutex
	var scopes []string
	prim := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		scope := ""
		if i := strings.Index(auth, "Credential="); i >= 0 {
			scope = strings.SplitN(auth[i+len("Credential="):], ",", 2)[0]
		}
		mu.Lock()
		scopes = append(scopes, r.Method+" "+scope)
		mu.Unlock()
		if r.URL.Query().Has("location") {
			fmt.Fprint(w, `<?xml version="1.0" encoding="UTF-8"?><LocationConstraint>us-east-va</LocationConstraint>`)
			return
		}
		if r.Method == http.MethodPut {
			w.Header().Set("ETag", `"put"`)
			return
		}
		w.WriteHeader(http.StatusNotFound)
		if r.Method == http.MethodGet {
			fmt.Fprint(w, `<Error><Code>NoSuchKey</Code></Error>`)
		}
	}))
	defer prim.Close()
	fb := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.Header().Set("x-amz-bucket-region", "us-west-or")
		w.WriteHeader(http.StatusForbidden)
		if r.Method == http.MethodGet {
			fmt.Fprint(w, `<Error><Code>AccessDenied</Code><Message>The specified key does not exist in this region</Message><Region>us-west-or</Region></Error>`)
		}
	}))
	defer fb.Close()
	c, err := New(Config{Endpoint: prim.URL, Region: "", Bucket: "bkt", AccessKey: "a", SecretKey: "b",
		Fallback: FallbackConfig{Endpoint: fb.URL, AccessKey: "fa", SecretKey: "fb"}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err = c.Mc().StatObject(ctx, "bkt", "k", minio.StatObjectOptions{})
	if err == nil || minio.ToErrorResponse(err).Code == "NoSuchKey" {
		t.Fatalf("HEAD: %v; want a non-NoSuchKey failure", err)
	}
	o, err := c.Mc().GetObject(ctx, "bkt", "k2", minio.GetObjectOptions{})
	if err == nil {
		_, err = io.ReadAll(o)
		o.Close()
	}
	er := minio.ToErrorResponse(err)
	if err == nil || er.Code == "NoSuchKey" || strings.Contains(strings.ToLower(er.Message), "does not exist") {
		t.Fatalf("GET: %v (code %q); want a failure that does not read as absent", err, er.Code)
	}
	if _, err := c.Mc().PutObject(ctx, "bkt", "after", strings.NewReader("x"), 1, minio.PutObjectOptions{}); err != nil {
		t.Fatalf("PUT after the failed fallback reads: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, sc := range scopes {
		if strings.Contains(sc, "us-west-or") {
			t.Fatalf("a primary request was signed for the fallback's region: %v", scopes)
		}
	}
}

// Five failures in a row open the breaker: the next read is answered 424
// without asking the dead fallback (no request storm), and not as absent.
func TestFallbackBreakerStopsAskingADeadStore(t *testing.T) {
	c, _, fb := pair(t, false)
	for i := 0; i < 8; i++ {
		fb.status[fmt.Sprintf("prod/dead%d", i)] = http.StatusServiceUnavailable
	}
	for i := 0; i < 8; i++ {
		_, err := c.Mc().StatObject(context.Background(), fbBucket, fmt.Sprintf("prod/dead%d", i), minio.StatObjectOptions{})
		if err == nil || minio.ToErrorResponse(err).Code == "NoSuchKey" {
			t.Fatalf("read %d with a dead fallback: %v; want a non-NoSuchKey failure", i, err)
		}
	}
	if n := len(fb.seen()); int32(n) != breakerAfter {
		t.Fatalf("dead fallback asked %d times for 8 reads; want %d (then the breaker answers)", n, breakerAfter)
	}
}

// A redirect is not "found": it must not count as a hit (the counter decides
// when the fallback can go) and must not be returned as the object.
func TestFallbackRedirectIsNotAHit(t *testing.T) {
	c, _, fb := pair(t, false)
	fb.status["prod/moved"] = http.StatusMovedPermanently
	before := FallbackHits()
	_, err := c.Mc().StatObject(context.Background(), fbBucket, "prod/moved", minio.StatObjectOptions{})
	if err == nil {
		t.Fatal("a 301 from the fallback read as the object")
	}
	if d := FallbackHits() - before; d != 0 {
		t.Fatalf("a 301 counted as %d hit(s)", d)
	}
}

// PT_S3_ENDPOINT with an explicit default port still matches the requests
// minio sends (it drops :443/:80 from the host).
func TestFallbackDefaultPortStillMatches(t *testing.T) {
	ft := &fallbackTransport{bucket: "bkt", primaryHost: stripDefaultPort("s3.new.example:443")}
	u, _ := url.Parse("https://s3.new.example/bkt/prod/k")
	if _, _, ok := ft.objectPath(&http.Request{Method: "GET", URL: u, Header: http.Header{}}); !ok {
		t.Fatal("an explicit :443 endpoint never matched its own requests")
	}
}

// The breaker must close again: misses while it is open are not attempts
// (they neither count nor extend the window), so the first miss after the
// window asks the fallback, and an answer closes the breaker.
func TestFallbackBreakerReopensToAProbe(t *testing.T) {
	old := breakerOpen
	breakerOpen = 300 * time.Millisecond
	t.Cleanup(func() { breakerOpen = old })
	c, _, fb := pair(t, false)
	fb.status["prod/blip"] = http.StatusForbidden // not retried: one attempt per read
	for i := 0; i < int(breakerAfter); i++ {
		_, _ = c.Mc().StatObject(context.Background(), fbBucket, "prod/blip", minio.StatObjectOptions{})
	}
	asked := len(fb.seen())
	// Misses every 50 ms during the window: answered without asking.
	deadline := time.Now().Add(breakerOpen + 200*time.Millisecond)
	for time.Now().Before(deadline) {
		_, _ = c.Mc().StatObject(context.Background(), fbBucket, "prod/blip", minio.StatObjectOptions{})
		time.Sleep(50 * time.Millisecond)
	}
	if n := len(fb.seen()) - asked; n > 2 {
		t.Fatalf("fallback asked %d times while the breaker should mostly have been open", n)
	}
	// The old store recovers: the next miss probes it and is served.
	delete(fb.status, "prod/blip")
	fb.objects["prod/blip"] = "back"
	time.Sleep(breakerOpen)
	got, err := readAll(t, c, "prod/blip", minio.GetObjectOptions{})
	if err != nil || got != "back" {
		t.Fatalf("after the window the fallback was not asked again: %q, %v", got, err)
	}
}

// A fallback that accepts the connection but never answers counts as failing
// within fallbackHeaderTimeout, instead of costing every caller its whole
// deadline; the answer is a failure, not NoSuchKey.
func TestFallbackThatHangsFailsFast(t *testing.T) {
	old := fallbackHeaderTimeout
	fallbackHeaderTimeout = 150 * time.Millisecond
	t.Cleanup(func() { fallbackHeaderTimeout = old })
	release := make(chan struct{})
	hang := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() { close(release); hang.Close() })
	ps := httptest.NewServer(http.HandlerFunc((&fakeStore{t: t, name: "primary", objects: map[string]string{}, status: map[string]int{}}).serve))
	t.Cleanup(ps.Close)
	c, err := New(Config{Endpoint: ps.URL, Region: "us-east-va", Bucket: fbBucket, AccessKey: "PRIMARYAK", SecretKey: "primary-secret",
		Fallback: FallbackConfig{Endpoint: hang.URL, Region: fbRegion, AccessKey: fbAK, SecretKey: fbSK}})
	if err != nil {
		t.Fatal(err)
	}
	before := FallbackFailures()
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_, err = c.Mc().StatObject(ctx, fbBucket, "prod/x", minio.StatObjectOptions{})
	took := time.Since(t0)
	if err == nil || minio.ToErrorResponse(err).Code == "NoSuchKey" {
		t.Fatalf("hanging fallback: %v; want a failure that is not NoSuchKey", err)
	}
	if FallbackFailures() == before {
		t.Fatal("a hanging fallback was not counted as a failure")
	}
	if took > 10*time.Second {
		t.Fatalf("a hanging fallback cost the caller %s", took)
	}
}
