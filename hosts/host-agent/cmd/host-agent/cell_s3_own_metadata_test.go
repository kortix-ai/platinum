package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// A Worker's own metadata may spell `orgs/`: `x-amz-meta-path: users/orgs/a.json`
// or `Content-Disposition: attachment; filename="orgs/q3.pdf"`. The header
// backstop refused any provider header holding `orgs/`, so such an object was
// stored, and then every GET and HEAD of it answered 502.

// cellS3HeaderAnswer drives the real handler against a provider that answers
// with status and headers (and no body), and returns what the guest gets.
func cellS3HeaderAnswer(t *testing.T, method, target string, status int, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	resetCellS3(t)
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		for k, v := range headers {
			w.Header().Set(k, v)
		}
		w.WriteHeader(status)
	}
	g := newTestCellGateway(t, fp)
	// Hand a redirect to the guest rather than chase it: the question is what
	// the guest is told.
	c := *g.client
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	g.client = &c
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, method, target, time.Now().UTC(), nil))
	return rec
}

func TestGatewayAnswersAnObjectWhoseOwnMetadataSaysOrgs(t *testing.T) {
	own := map[string]string{
		"X-Amz-Meta-Path":     "users/orgs/a.json",
		"X-Amz-Meta-Tenant":   "orgs/org_2/workers/x/k", // the guest's own text, spelled like a path
		"Content-Disposition": `attachment; filename="orgs/q3.pdf"`,
		"Content-Type":        "text/plain; profile=orgs/x",
		"Cache-Control":       "max-age=60, orgs/x",
	}
	for _, tc := range []struct {
		method, target string
		status         int
	}{
		{"GET", "/bkt/workers/w/users/orgs/a.json", 200},
		{"HEAD", "/bkt/workers/w/users/orgs/a.json", 200},
		{"GET", "/bkt/workers/w/k", 206},
		{"GET", "/bkt/workers/w/k", 304},
		{"GET", "/bkt/workers/w/k?response-content-disposition=attachment%3B%20filename%3Dorgs%2Fq3.pdf", 200},
		{"GET", "/bkt/workers/w/k?partNumber=1", 206},
	} {
		rec := cellS3HeaderAnswer(t, tc.method, tc.target, tc.status, own)
		if rec.Code != tc.status {
			t.Fatalf("%s %s (%d): the guest got %d: %s", tc.method, tc.target, tc.status, rec.Code, rec.Body.String())
		}
		for k, v := range own {
			if tc.status == http.StatusNotModified && k == "Content-Type" {
				continue // net/http does not send a Content-Type with a 304
			}
			if got := rec.Header().Get(k); got != v {
				t.Fatalf("%s %s (%d): %s = %q, want %q", tc.method, tc.target, tc.status, k, got, v)
			}
		}
	}
}

// The fence still comes off an object's own metadata, as before.
func TestGatewayStillTranslatesTheFenceInOwnMetadata(t *testing.T) {
	rec := cellS3HeaderAnswer(t, "GET", "/bkt/workers/w/k", 200, map[string]string{
		"X-Amz-Meta-Src": "orgs/org_1/workers/w/log/1.ltx",
	})
	if rec.Code != 200 || rec.Header().Get("X-Amz-Meta-Src") != "workers/w/log/1.ltx" {
		t.Fatalf("got %d, X-Amz-Meta-Src %q", rec.Code, rec.Header().Get("X-Amz-Meta-Src"))
	}
}

// Everything that is not an object's own metadata keeps the backstop: another
// header of the same answer, and any header of any other answer.
func TestGatewayStillRefusesOrgsOutsideAnObjectsOwnMetadata(t *testing.T) {
	for name, tc := range map[string]struct {
		method, target string
		status         int
		headers        map[string]string
	}{
		"a Location on an object GET":         {"GET", "/bkt/workers/w/k", 200, map[string]string{"Location": "https://s3/bkt/orgs/org_2/workers/x/k"}},
		"an unlisted header on an object GET": {"GET", "/bkt/workers/w/k", 200, map[string]string{"X-Provider-Path": "orgs/org_2/k"}},
		"a redirect":                          {"GET", "/bkt/workers/w/k", 307, map[string]string{"Location": "https://s3/bkt/orgs/org_2/k"}},
		"metadata on an error":                {"GET", "/bkt/workers/w/k", 404, map[string]string{"X-Amz-Meta-A": "orgs/org_2/k"}},
		"metadata on a forbidden answer":      {"HEAD", "/bkt/workers/w/k", 403, map[string]string{"X-Amz-Meta-A": "orgs/org_2/k"}},
		"metadata on a listing":               {"GET", "/bkt/?list-type=2", 200, map[string]string{"X-Amz-Meta-A": "orgs/org_2/k"}},
		"metadata on ListParts":               {"GET", "/bkt/workers/w/k?uploadId=u1", 200, map[string]string{"X-Amz-Meta-A": "orgs/org_2/k"}},
		"metadata on a PUT answer":            {"PUT", "/bkt/workers/w/k", 200, map[string]string{"X-Amz-Meta-A": "orgs/org_2/k"}},
		"metadata on a DELETE answer":         {"DELETE", "/bkt/workers/w/k", 204, map[string]string{"X-Amz-Meta-A": "orgs/org_2/k"}},
	} {
		rec := cellS3HeaderAnswer(t, tc.method, tc.target, tc.status, tc.headers)
		if rec.Code != http.StatusBadGateway {
			t.Errorf("%s: forwarded as %d with %v", name, rec.Code, rec.Header())
		}
	}
}

// A retention or legal hold would keep an object past the Worker's and the
// org's deletion. The CP endpoint refused these headers; this gateway did not.
func TestGatewayRefusesObjectLockHeaders(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	now := time.Now().UTC()
	for h, v := range map[string]string{
		"X-Amz-Object-Lock-Mode":              "COMPLIANCE",
		"X-Amz-Object-Lock-Retain-Until-Date": "2099-01-01T00:00:00Z",
		"X-Amz-Object-Lock-Legal-Hold":        "ON",
		"x-amz-bypass-governance-retention":   "true",
	} {
		for _, req := range []struct{ method, target string }{
			{"PUT", "/bkt/workers/w/k"},
			{"POST", "/bkt/workers/w/k?uploads"},
			{"DELETE", "/bkt/workers/w/k"},
		} {
			fp.reset()
			rec := httptest.NewRecorder()
			g.ServeHTTP(rec, signCellS3(t, id, req.method, req.target, now, map[string]string{h: v}))
			if fpPath(fp) != "" {
				t.Fatalf("%s %s with %s reached the provider", req.method, req.target, h)
			}
			if rec.Code < 400 {
				t.Fatalf("%s %s with %s answered %d", req.method, req.target, h, rec.Code)
			}
		}
	}
}
