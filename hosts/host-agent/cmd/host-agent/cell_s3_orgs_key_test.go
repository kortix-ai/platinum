package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A Worker may name an object with `orgs/` inside it: `users/orgs/acme.json` is
// an ordinary key. The backstop read the gateway's whole OUTPUT for `orgs/`, so
// every listing that held such a key answered 502, and so did completing a
// multipart upload of one (after the object was written) and a NoSuchKey for
// one. The CP gateway learned this in 732afe474; the host gateway had not.

// cellS3Answer drives the real handler against a provider that answers with
// status and body, and returns what the guest gets.
func cellS3Answer(t *testing.T, method, target string, status int, body string) *httptest.ResponseRecorder {
	t.Helper()
	resetCellS3(t)
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, method, target, time.Now().UTC(), nil))
	return rec
}

func TestGatewayListsAKeyThatContainsOrgs(t *testing.T) {
	rec := cellS3Answer(t, "GET", "/bkt/?list-type=2&prefix=workers%2Fw%2F", 200,
		`<?xml version="1.0" encoding="UTF-8"?>`+
			`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bkt</Name><Prefix>orgs/org_1/workers/w/</Prefix>`+
			`<Contents><Key>orgs/org_1/workers/w/users/orgs/acme.json</Key><Size>7</Size></Contents>`+
			`<Contents><Key>orgs/org_1/workers/w/orgs/org_2/workers/x/k</Key><Size>8</Size></Contents>`+
			`<CommonPrefixes><Prefix>orgs/org_1/workers/w/r2/orgs/</Prefix></CommonPrefixes>`+
			`</ListBucketResult>`)
	if rec.Code != 200 {
		t.Fatalf("a listing of the Worker's own keys answered %d: %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, want := range []string{
		"<Prefix>workers/w/</Prefix>",
		"<Key>workers/w/users/orgs/acme.json</Key>",
		// The guest's own key, spelled like another tenant's path. It is the
		// guest's: it is under the guest's fence.
		"<Key>workers/w/orgs/org_2/workers/x/k</Key>",
		"<Prefix>workers/w/r2/orgs/</Prefix>",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("listing lost %q:\n%s", want, body)
		}
	}
	if strings.Contains(body, "orgs/org_1/workers/w/") {
		t.Fatalf("the fence reached the guest:\n%s", body)
	}
}

func TestGatewayCompletesAMultipartUploadOfAKeyThatContainsOrgs(t *testing.T) {
	rec := cellS3Answer(t, "POST", "/bkt/workers/w/users/orgs/a.bin?uploadId=u1", 200,
		`<CompleteMultipartUploadResult><Location>http://h/bkt/orgs/org_1/workers/w/users/orgs/a.bin</Location>`+
			`<Bucket>bkt</Bucket><Key>orgs/org_1/workers/w/users/orgs/a.bin</Key><ETag>"e-2"</ETag></CompleteMultipartUploadResult>`)
	if rec.Code != 200 {
		t.Fatalf("completing the upload answered %d after the provider wrote the object: %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, want := range []string{
		"<Location>http://h/bkt/workers/w/users/orgs/a.bin</Location>",
		"<Key>workers/w/users/orgs/a.bin</Key>",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("result lost %q:\n%s", want, body)
		}
	}
}

func TestGatewayForwardsANoSuchKeyForAKeyThatContainsOrgs(t *testing.T) {
	rec := cellS3Answer(t, "GET", "/bkt/workers/w/users/orgs/gone.json", 404,
		`<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message>`+
			`<Key>orgs/org_1/workers/w/users/orgs/gone.json</Key>`+
			`<Resource>/bkt/orgs/org_1/workers/w/users/orgs/gone.json</Resource></Error>`)
	if rec.Code != 404 {
		t.Fatalf("an honest NoSuchKey became %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "<Resource>/bkt/workers/w/users/orgs/gone.json</Resource>") {
		t.Fatalf("resource not translated:\n%s", rec.Body.String())
	}
}

// What the backstop must still refuse. Each of these names the namespace in a
// place the rewrite did not prove to be the guest's own key.
func TestCellS3BackstopStillRefusesWhatItDidNotProve(t *testing.T) {
	org := tf("org_1")
	for name, raw := range map[string]string{
		"another org's key":                   `<ListBucketResult><Contents><Key>orgs/org_2/workers/w/k</Key></Contents></ListBucketResult>`,
		"a sibling Worker's key":              `<ListBucketResult><Contents><Key>orgs/org_1/workers/other/k</Key></Contents></ListBucketResult>`,
		"an element nobody listed":            `<Error><Code>X</Code><Message>orgs/org_2/workers/x/secret</Message></Error>`,
		"the fleet's own fence, unlisted":     `<Error><Detail>orgs/org_1/workers/w/k</Detail></Error>`,
		"an attribute":                        `<ListBucketResult a="orgs/org_2/k"></ListBucketResult>`,
		"a comment":                           `<ListBucketResult><!-- orgs/org_2/k --></ListBucketResult>`,
		"a processing instruction":            `<ListBucketResult><?pi orgs/org_2/k?></ListBucketResult>`,
		"split across CDATA":                  `<Error><Message>or<![CDATA[gs/org_2/k]]></Message></Error>`,
		"an entity-encoded slash":             `<Error><Message>orgs&#47;org_2/k</Message></Error>`,
		"a sibling before the fence":          `<Error><Resource>/bkt/orgs/org_1/workers/other/orgs/org_1/workers/w/k</Resource></Error>`,
		"another org in a Location":           `<CompleteMultipartUploadResult><Location>http://h/bkt/orgs/org_2/workers/w/k</Location></CompleteMultipartUploadResult>`,
		"the org root without the fence":      `<Error><Resource>/bkt/orgs/org_1/k</Resource></Error>`,
		"a Resource split before the fence":   `<Error><Resource>/bkt/or<![CDATA[gs/org_1/workers/w/k]]></Resource></Error>`,
		"a key element holding a second part": `<ListBucketResult><Contents><Key>orgs/org_1/workers/w/a<![CDATA[orgs/org_2/k]]></Key></Contents></ListBucketResult>`,
	} {
		if out, err := rewriteCellS3XMLKeys([]byte(raw), org); err == nil {
			t.Errorf("%s: forwarded as %s", name, out)
		}
	}
}

// And the guest's own keys, wherever the rewrite proves them, come back exactly.
func TestCellS3OwnKeysWithOrgsRoundTrip(t *testing.T) {
	org := tf("org_1")
	for raw, want := range map[string]string{
		`<a><Key>orgs/org_1/workers/w/orgs/</Key></a>`:                                                `<a><Key>workers/w/orgs/</Key></a>`,
		`<a><Key>orgs/org_1/workers/w/a/orgs/org_1/workers/w/b</Key></a>`:                             `<a><Key>workers/w/a/orgs/org_1/workers/w/b</Key></a>`,
		`<a><Resource>/bkt/orgs/org_1/workers/w/a/orgs/org_1/workers/w/b</Resource></a>`:              `<a><Resource>/bkt/workers/w/a/orgs/org_1/workers/w/b</Resource></a>`,
		`<a><Location>http://h/bkt/orgs/org_1/workers/w/x/orgs/y</Location></a>`:                      `<a><Location>http://h/bkt/workers/w/x/orgs/y</Location></a>`,
		`<a><Key>orgs/org_1/workers/w/q&amp;orgs/&lt;1&gt;</Key><Size>1</Size></a>`:                   `<a><Key>workers/w/q&amp;orgs/&lt;1&gt;</Key><Size>1</Size></a>`,
		`<a><Key>orgs/org_1/workers/w/k</Key><NextContinuationToken>b3Jn</NextContinuationToken></a>`: `<a><Key>workers/w/k</Key><NextContinuationToken>b3Jn</NextContinuationToken></a>`,
	} {
		out, err := rewriteCellS3XMLKeys([]byte(raw), org)
		if err != nil {
			t.Errorf("%s: refused: %v", raw, err)
			continue
		}
		if string(out) != want {
			t.Errorf("%s:\n got %s\nwant %s", raw, out, want)
		}
	}
}
