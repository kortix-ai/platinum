package s3

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// A LIST that succeeds proves that a LIST succeeds.
//
// ListBucket and GetObject are separate grants, and a prefix-scoped policy can
// allow one prefix and refuse its sibling. The materializer does neither of
// those things for a living — it GETs objects, out of chunks/ and out of the
// chunks-trash/ quarantine it falls back to. A probe that stops at LIST calls a
// host healthy on the strength of an operation it never performs.

// fakeS3 answers LIST for any prefix, and GET according to `getStatus` keyed by
// the prefix the object sits under.
func fakeS3(t *testing.T, objectsIn map[string]bool, getStatus map[string]int) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.Method == http.MethodGet && q.Get("list-type") == "2" {
			prefix := q.Get("prefix")
			var contents string
			// A non-recursive LIST (delimiter set) gets COMMON PREFIXES back,
			// not objects — chunks are sharded two hex chars deep. Answering
			// faithfully is what makes a regression to non-recursive fail here
			// instead of only against a real bucket.
			if q.Get("delimiter") != "" {
				w.Header().Set("Content-Type", "application/xml")
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>`+
					`<ListBucketResult><Name>probe-bucket</Name><Prefix>%s</Prefix>`+
					`<KeyCount>1</KeyCount><MaxKeys>1</MaxKeys><IsTruncated>false</IsTruncated>`+
					`<CommonPrefixes><Prefix>%sab/</Prefix></CommonPrefixes></ListBucketResult>`, prefix, prefix)
				return
			}
			if objectsIn[prefix] {
				contents = fmt.Sprintf(
					`<Contents><Key>%sab/abc</Key><Size>1024</Size>`+
						`<LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents>`, prefix)
			}
			w.Header().Set("Content-Type", "application/xml")
			fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>`+
				`<ListBucketResult><Name>probe-bucket</Name><Prefix>%s</Prefix>`+
				`<KeyCount>1</KeyCount><MaxKeys>1</MaxKeys><IsTruncated>false</IsTruncated>%s</ListBucketResult>`,
				prefix, contents)
			return
		}
		// Object GET (ranged). Matched WITH the trailing slash: "local/chunks/"
		// is a string prefix of "local/chunks-trash/", so trimming it would let
		// map iteration order decide which rule wins.
		for prefix, code := range getStatus {
			if strings.Contains(r.URL.Path, "/"+prefix) {
				if code != 200 {
					w.WriteHeader(code)
					fmt.Fprint(w, `<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>`)
					return
				}
				w.Header().Set("Content-Range", "bytes 0-0/1024")
				w.Header().Set("Last-Modified", "Thu, 01 Jan 2026 00:00:00 GMT")
				w.Header().Set("Content-Length", "1")
				w.WriteHeader(http.StatusPartialContent)
				fmt.Fprint(w, "x")
				return
			}
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func probeClient(t *testing.T, srv *httptest.Server) *Client {
	t.Helper()
	c, err := New(Config{
		Endpoint: strings.TrimPrefix(srv.URL, "http://"), Region: "test",
		Bucket: "probe-bucket", AccessKey: "k", SecretKey: "s", Prefix: "local", UseSSL: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestProbeDetectsListOkGetDenied(t *testing.T) {
	// The exact shape a ListBucket-only grant produces. Before the probe fetched
	// an object, this host reported itself fully capable and then failed every
	// materialize.
	srv := fakeS3(t,
		map[string]bool{"local/chunks/": true, "local/chunks-trash/": true},
		map[string]int{"local/chunks/": 403, "local/chunks-trash/": 403})
	res, err := probeClient(t, srv).ProbeRead(context.Background())
	if err == nil {
		t.Fatal("a bucket that lists but refuses GET must fail the probe")
	}
	if !res.ChunksListed {
		t.Error("the LIST did succeed and the result should say so")
	}
	if res.ChunksRead {
		t.Error("nothing was read; the probe must not claim a verified read")
	}
	if strings.Contains(res.Summary(), "read verified") {
		t.Errorf("summary overclaims: %s", res.Summary())
	}
}

func TestProbeDetectsTrashPrefixDenied(t *testing.T) {
	// The likeliest real gap: a policy written before the quarantine namespace
	// existed grants chunks/ and knows nothing about chunks-trash/. Such a host
	// loses the fallback silently — it just fails the materialize instead of
	// recovering the chunk that is sitting right there.
	srv := fakeS3(t,
		map[string]bool{"local/chunks/": true, "local/chunks-trash/": true},
		map[string]int{"local/chunks/": 200, "local/chunks-trash/": 403})
	res, err := probeClient(t, srv).ProbeRead(context.Background())
	if err == nil {
		t.Fatal("a host that cannot read the quarantine must fail the probe")
	}
	if !res.ChunksRead {
		t.Error("chunks/ was readable and the result should say so")
	}
	if res.TrashRead {
		t.Error("chunks-trash/ was refused; the probe must not claim it")
	}
}

func TestProbePassesWhenBothPrefixesRead(t *testing.T) {
	srv := fakeS3(t,
		map[string]bool{"local/chunks/": true, "local/chunks-trash/": true},
		map[string]int{"local/chunks/": 200, "local/chunks-trash/": 200})
	res, err := probeClient(t, srv).ProbeRead(context.Background())
	if err != nil {
		t.Fatalf("probe should pass: %v", err)
	}
	if !res.ChunksRead || !res.TrashRead {
		t.Fatalf("both prefixes were readable: %+v", res)
	}
}

func TestEmptyNamespaceIsAPassButNotAVerifiedRead(t *testing.T) {
	// A fleet that has not built anything yet is legitimately empty, and there
	// is no object to GET. That must not fail the host — but it must not be
	// reported as a verified read either.
	srv := fakeS3(t, map[string]bool{}, map[string]int{})
	res, err := probeClient(t, srv).ProbeRead(context.Background())
	if err != nil {
		t.Fatalf("an empty namespace is not a failure: %v", err)
	}
	if res.ChunksRead || res.TrashRead {
		t.Error("nothing was read; the probe must not claim otherwise")
	}
	if !strings.Contains(res.Summary(), "empty") {
		t.Errorf("summary should say the namespace was empty: %s", res.Summary())
	}
}
