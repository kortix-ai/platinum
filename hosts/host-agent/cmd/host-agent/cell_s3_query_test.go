package main

import (
	"net/http/httptest"
	"testing"
	"time"
)

// Only the query parameters an object get/put/list/delete and a multipart
// upload need reach the provider. `?acl` on a key made the object public in a
// bucket every org shares; `?retention`/`?legal-hold` locked it; the bucket's
// `?policy`/`?acl` were readable. Every key is inside the cell's fleet
// (workers/w), so a refusal here can only be the query parameter.
func TestGatewayForwardsOnlyTheSubresourcesItNeeds(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	refused := []struct{ method, target string }{
		{"PUT", "/bkt/workers/w/log/x?acl"},
		{"PUT", "/bkt/workers/w/log/x?retention"},
		{"PUT", "/bkt/workers/w/log/x?legal-hold"},
		{"PUT", "/bkt/workers/w/log/x?tagging"},
		{"GET", "/bkt/?policy"},
		{"GET", "/bkt/?acl"},
		{"GET", "/bkt/?lifecycle"},
		{"GET", "/bkt/workers/w/log/x?acl"},
		{"DELETE", "/bkt/workers/w/log/x?tagging"},
	}
	for _, c := range refused {
		fp.reset()
		rec := httptest.NewRecorder()
		g.ServeHTTP(rec, signCellS3(t, id, c.method, c.target, time.Now().UTC(), nil))
		if rec.Code != 403 {
			t.Errorf("%s %s: status %d, want 403", c.method, c.target, rec.Code)
		}
		if p, _, _, _ := fp.seen(); p != "" {
			t.Errorf("%s %s reached the provider (%s)", c.method, c.target, p)
		}
	}

	allowed := []struct{ method, target string }{
		{"GET", "/bkt/?list-type=2&prefix=workers%2Fw%2Flog%2F&delimiter=%2F&max-keys=100"},
		{"GET", "/bkt/workers/w/log/x"},
		{"GET", "/bkt/workers/w/log/x?versionId=abc&x-id=GetObject"},
		{"PUT", "/bkt/workers/w/log/x?partNumber=1&uploadId=u1"},
		{"POST", "/bkt/workers/w/log/x?uploads"},
		{"DELETE", "/bkt/workers/w/log/x?uploadId=u1"},
	}
	for _, c := range allowed {
		fp.reset()
		rec := httptest.NewRecorder()
		g.ServeHTTP(rec, signCellS3(t, id, c.method, c.target, time.Now().UTC(), nil))
		if rec.Code == 403 {
			t.Errorf("%s %s: refused, want forwarded", c.method, c.target)
		}
		if p, _, _, _ := fp.seen(); p == "" {
			t.Errorf("%s %s never reached the provider (status %d)", c.method, c.target, rec.Code)
		}
	}
}
