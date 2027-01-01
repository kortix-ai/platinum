package main

import (
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7/pkg/signer"
)

// celld 0.6 sends DeleteObjects for every R2 delete() and for its GC sweeps.
// These pin the contract the gateway now offers for it: keys in the BODY are
// fenced exactly like keys in the path, the body the provider receives carries
// a digest of itself rather than of what the guest sent, and the result comes
// back in the guest's own namespace.

const cellS3DeleteBody = `<?xml version="1.0" encoding="UTF-8"?>` +
	`<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>false</Quiet>` +
	`<Object><Key>workers/w/r2/parity-r2/a b&amp;c.txt</Key></Object>` +
	`<Object><Key>workers/w/log/node-1/bundle/e1-2.ltxb</Key><VersionId>v1</VersionId></Object>` +
	`</Delete>`

func deleteRequest(t *testing.T, id *cellS3Identity, body string, hdrs map[string]string) *http.Request {
	t.Helper()
	r := signCellS3(t, id, "POST", "/bkt/?delete", time.Now().UTC(), hdrs)
	r.Body = io.NopCloser(strings.NewReader(body))
	r.ContentLength = int64(len(body))
	return r
}

func TestGatewayScopesEveryKeyInADeleteObjectsBody(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	var mu sync.Mutex
	var gotBody, gotMD5 string
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotBody, gotMD5 = string(b), r.Header.Get("Content-MD5")
		mu.Unlock()
		w.Header().Set("Content-Type", "application/xml")
		_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`+
			`<Deleted><Key>orgs/org_1/workers/w/r2/parity-r2/a b&amp;c.txt</Key></Deleted>`+
			`<Error><Key>orgs/org_1/workers/w/log/node-1/bundle/e1-2.ltxb</Key><Code>AccessDenied</Code><Message>no</Message></Error>`+
			`</DeleteResult>`)
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	// The guest's own integrity headers describe the body it sent; the gateway
	// rewrites that body, so forwarding them would be a guaranteed BadDigest.
	g.ServeHTTP(rec, deleteRequest(t, id, cellS3DeleteBody, map[string]string{
		"Content-MD5":           "AAAAAAAAAAAAAAAAAAAAAA==",
		"X-Amz-Checksum-Sha256": "AAAA",
	}))
	if rec.Code != 200 {
		t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
	}
	mu.Lock()
	body, md := gotBody, gotMD5
	mu.Unlock()
	if p, q := fpPath(fp), fpQuery(fp); strings.TrimSuffix(p, "/") != "/bkt" || !strings.Contains(q, "delete") {
		t.Fatalf("provider saw %s?%s", p, q)
	}
	for _, want := range []string{
		"<Key>orgs/org_1/workers/w/r2/parity-r2/a b&amp;c.txt</Key>",
		"<Key>orgs/org_1/workers/w/log/node-1/bundle/e1-2.ltxb</Key>",
		"<VersionId>v1</VersionId>",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("forwarded body lacks %s:\n%s", want, body)
		}
	}
	if strings.Count(body, "xmlns=") != 1 {
		t.Fatalf("namespace must be declared exactly once:\n%s", body)
	}
	sum := md5.Sum([]byte(body))
	if md != base64.StdEncoding.EncodeToString(sum[:]) {
		t.Fatalf("Content-MD5 %q does not describe the forwarded body", md)
	}
	_, _, _, hdr := fp.seen()
	if hdr.Get("X-Amz-Checksum-Sha256") != "" {
		t.Fatal("the guest's checksum of a body that no longer exists was forwarded")
	}
	out := rec.Body.String()
	if strings.Contains(out, "orgs/") || !strings.Contains(out, "<Key>workers/w/r2/parity-r2/a b&amp;c.txt</Key>") ||
		!strings.Contains(out, "<Key>workers/w/log/node-1/bundle/e1-2.ltxb</Key>") {
		t.Fatalf("result not in the guest's namespace:\n%s", out)
	}
}

// Every body below would delete something outside the guest's prefix, or is a
// shape the scoper has not reasoned about. None may reach the provider.
func TestGatewayRefusesADeleteObjectsBodyItCannotFence(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	for name, body := range map[string]string{
		"traversal":          `<Delete><Object><Key>workers/w/../../org_2/secret</Key></Object></Delete>`,
		"traversal mid-key":  `<Delete><Object><Key>workers/w/a/../../../org_2/x</Key></Object></Delete>`,
		"NUL":                "<Delete><Object><Key>workers/w/a\x00b</Key></Object></Delete>",
		"unknown element":    `<Delete><Object><Key>workers/w/a</Key><Bucket>other</Bucket></Object></Delete>`,
		"key outside Object": `<Delete><Key>workers/w/a</Key></Delete>`,
		"second root":        `<Delete><Object><Key>workers/w/a</Key></Object></Delete><Delete><Object><Key>workers/w/b</Key></Object></Delete>`,
		"wrong root":         `<Other><Object><Key>workers/w/a</Key></Object></Other>`,
		"sibling worker":     `<Delete><Object><Key>workers/w/a</Key></Object><Object><Key>workers/other/deploy/current.json</Key></Object></Delete>`,
		"org root":           `<Delete><Object><Key>deploy/current.json</Key></Object></Delete>`,
		"no key":             `<Delete><Quiet>true</Quiet></Delete>`,
		"doctype":            `<!DOCTYPE d [<!ENTITY x "../org_2/k">]><Delete><Object><Key>&x;</Key></Object></Delete>`,
		"truncated":          `<Delete><Object><Key>a`,
		"oversized":          `<Delete><Object><Key>` + strings.Repeat("k", cellS3DeleteBodyMax) + `</Key></Object></Delete>`,
	} {
		fp.reset()
		rec := httptest.NewRecorder()
		g.ServeHTTP(rec, deleteRequest(t, id, body, nil))
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s: status %d, want 403", name, rec.Code)
		}
		if fpPath(fp) != "" {
			t.Errorf("%s: forwarded to the provider", name)
		}
	}
}

// The scoper is the fence for this operation, so it is held to the path fence's
// spelling rules: whatever cellS3ScopeKey does to a key in a URL, it does to the
// same key in a body. Otherwise PUT k and DELETE-batch k address two objects.
func TestDeleteObjectsScopesKeysExactlyAsThePathDoes(t *testing.T) {
	for _, key := range []string{gk("a/b"), gk("a//b"), gk("x/"), "./" + gk("a"), gk("sp ace/ü~*.txt"), gk("%2F"),
		"a/b", "workers/other/a", "workers/" + testCellWorker} {
		want, werr := cellS3ScopeKey(tf("org_1"), key)
		var esc strings.Builder
		_ = xml.EscapeText(&esc, []byte(key))
		got, gerr := scopeCellS3DeleteBody([]byte("<Delete><Object><Key>"+esc.String()+"</Key></Object></Delete>"), tf("org_1"))
		if (werr != nil) != (gerr != nil) {
			t.Fatalf("%q: path err %v, body err %v", key, werr, gerr)
		}
		if werr != nil {
			continue
		}
		var wantEsc strings.Builder
		_ = xml.EscapeText(&wantEsc, []byte(want))
		if !strings.Contains(string(got), "<Key>"+wantEsc.String()+"</Key>") {
			t.Fatalf("%q: body scoped to %s, path to %s", key, got, want)
		}
	}
}

// verifyProviderSigV4 checks a request the way the PROVIDER does: over the
// headers as they arrived on the wire, with the provider's own secret.
func verifyProviderSigV4(r *http.Request, secret string) error {
	_, scopeDate, region, signed, signature, err := parseCellS3Authorization(r)
	if err != nil {
		return err
	}
	headers, err := canonicalGatewayHeaders(r, signed)
	if err != nil {
		return err
	}
	canonical := strings.Join([]string{
		r.Method, canonicalGatewayPath(r.URL), canonicalGatewayQuery(r.URL),
		headers, signed, r.Header.Get("X-Amz-Content-Sha256"),
	}, "\n")
	amzDate := r.Header.Get("X-Amz-Date")
	scope := strings.Join([]string{scopeDate, region, "s3", "aws4_request"}, "/")
	key := hmacSHA256([]byte("AWS4"+secret), []byte(scopeDate))
	key = hmacSHA256(key, []byte(region))
	key = hmacSHA256(key, []byte("s3"))
	key = hmacSHA256(key, []byte("aws4_request"))
	want := hex.EncodeToString(hmacSHA256(key, []byte("AWS4-HMAC-SHA256\n"+amzDate+"\n"+scope+"\n"+sha256Hex([]byte(canonical)))))
	if want != signature {
		return fmt.Errorf("SignatureDoesNotMatch (signed %s)", signed)
	}
	return nil
}

// THE BUG A REAL PROVIDER FOUND (dev, 2026-10-20): every R2 delete from a cell
// came back "removed 0 of N keys". A request that reaches the gateway through a
// real net/http server keeps the guest's Content-Length in r.Header. The header
// copy carried it over, the signer signed it, and the transport then sent the
// SCOPED body's length — longer by the org prefix on every key. Scaleway
// recomputed the signature over the length it received: SignatureDoesNotMatch.
//
// The other tests here call ServeHTTP with a hand-built request, which has no
// Content-Length header at all, so they could not see it. This one is wired
// like production on both sides: a real server in front of the gateway, and a
// provider that verifies the signature over what arrived on the wire.
func TestDeleteObjectsSignatureSurvivesTheBodyRewrite(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		if err := verifyProviderSigV4(r, "PROVIDERSK"); err != nil {
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, "<Error><Code>SignatureDoesNotMatch</Code><Message>"+err.Error()+"</Message></Error>")
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/xml")
		_, _ = io.WriteString(w, `<DeleteResult><Deleted><Key>orgs/org_1/workers/w/r2/b/k</Key></Deleted></DeleteResult>`)
	}
	gw := httptest.NewServer(newTestCellGateway(t, fp))
	t.Cleanup(gw.Close)
	// Unbound: the guest is this test process, on loopback.
	id := mustMintCellS3(t, "sbx_A", "org_1", "")

	send := func(method, path, body string, hdr map[string]string) (int, string) {
		req, err := http.NewRequest(method, gw.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.ContentLength = int64(len(body))
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
		signer.SignV4(*req, id.AccessKey, id.SecretKey, "", cellS3TestRegion)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(raw)
	}

	// The control: a body the gateway forwards untouched signs fine.
	if code, out := send("PUT", "/bkt/workers/w/r2/b/k", "x", nil); code != 200 {
		t.Fatalf("control PUT: %d %s", code, out)
	}
	body := `<Delete><Object><Key>workers/w/r2/b/k</Key></Object></Delete>`
	sum := md5.Sum([]byte(body))
	code, out := send("POST", "/bkt/?delete", body, map[string]string{
		"Content-Type": "application/xml",
		"Content-MD5":  base64.StdEncoding.EncodeToString(sum[:]),
	})
	if code != 200 {
		t.Fatalf("the provider refused the rewritten DeleteObjects: %d %s", code, out)
	}
	if !strings.Contains(out, "<Key>workers/w/r2/b/k</Key>") {
		t.Fatalf("result not in the guest's namespace: %s", out)
	}
}
