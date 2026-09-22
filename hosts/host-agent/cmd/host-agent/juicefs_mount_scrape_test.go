package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// juicefsFakeMountMetrics builds a page shaped like the real JuiceFS client
// listener: large, labelled, and with the error counters a long way down.
//
// The sizes are not invented. allen-metal's /metrics is 170,361 bytes; its
// juicefs_fuse_ops_io_errors lines start at byte 77,568 and
// juicefs_object_request_errors at byte 155,707.
func juicefsFakeMountMetrics(instance string) string {
	var b strings.Builder
	labels := func(extra string) string {
		return `{instance="` + instance + `",juicefs_version="1.4.1+unknown",mp="/var/lib/platinum/juicefs/dev",vol_name="platinum-dev-juicefs"` + extra + `}`
	}
	for i := 0; b.Len() < 70<<10; i++ {
		fmt.Fprintf(&b, "juicefs_blockcache_read_hist_seconds_bucket%s %d\n", labels(``), i)
	}
	fmt.Fprintf(&b, "juicefs_fuse_ops_io_errors%s 47576\n", labels(`,errno="ENOENT"`))
	for i := 0; b.Len() < 150<<10; i++ {
		fmt.Fprintf(&b, "juicefs_fuse_ops_durations_histogram_seconds_bucket%s %d\n", labels(``), i)
	}
	fmt.Fprintf(&b, "juicefs_object_request_errors%s 12\n", labels(``))
	return b.String()
}

// THE SCRAPE NEVER SAW A SINGLE ERROR COUNTER.
//
// One resp.Body.Read() is not "read the body": it returns whatever one chunk
// the transport has, which on loopback is 32 KiB. Measured on allen-metal
// against head 27b419bc — a 256 KiB buffer, a 170,361-byte page, and
//
//	single Read returned 32768 bytes
//	saw juicefs_fuse_ops_io_errors: false
//	saw juicefs_object_request_errors: false
//
// so juicefsScrapeMountErrors returned (0, 0) on every heartbeat, for ever, and
// both `metadata_errors` (when the agent's own counter was 0) and
// `object_store_errors` were a constant zero that looked like health.
func TestMountErrorScrapeReadsPastTheFirstChunk(t *testing.T) {
	page := juicefsFakeMountMetrics("host-1")
	if len(page) < 150<<10 {
		t.Fatalf("the fixture is too small to exercise the bug: %d bytes", len(page))
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		_, _ = w.Write([]byte(page))
	}))
	defer srv.Close()

	metadataErrors, objectErrors, _, _, _ := juicefsScrapeMountErrorsAt(srv.URL)
	if metadataErrors != 47576 {
		t.Fatalf("the FUSE error counter at ~77 KiB was not read: got %d want 47576", metadataErrors)
	}
	if objectErrors != 12 {
		t.Fatalf("the object-store error counter at ~150 KiB was not read: got %d want 12", objectErrors)
	}
}

// THE LABELS WERE NOT DISCARDED, AND THE HOSTNAME DECIDED THE BUCKET.
//
// The classifier matched over the whole `name{labels}` token. On a host called
// `allen-metal` the instance label contains "meta", so EVERY error counter —
// including juicefs_object_request_errors — was filed as a metadata error. A
// bucket or mountpoint containing "s3" would push metadata errors the other
// way. Classification must read the metric name only.
func TestMountErrorScrapeClassifiesByNameNotByLabels(t *testing.T) {
	for _, instance := range []string{"allen-metal", "s3-edge-7", "plain"} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(juicefsFakeMountMetrics(instance)))
		}))
		metadataErrors, objectErrors, _, _, _ := juicefsScrapeMountErrorsAt(srv.URL)
		srv.Close()
		if metadataErrors != 47576 || objectErrors != 12 {
			t.Fatalf("instance %q changed the classification: metadata=%d object=%d want 47576/12",
				instance, metadataErrors, objectErrors)
		}
	}
}

// The bound is the point of the bounded read, so keep it provable: a listener
// that answers for ever must not be able to expand a heartbeat, and a scrape
// that hits the ceiling still reports what it managed to classify.
func TestMountErrorScrapeStaysBounded(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		line := []byte("juicefs_blockcache_hits{instance=\"x\"} 1\n")
		for sent := 0; sent < 64<<20; sent += len(line) {
			if _, err := w.Write(line); err != nil {
				return
			}
		}
	}))
	defer srv.Close()
	metadataErrors, objectErrors, _, _, _ := juicefsScrapeMountErrorsAt(srv.URL)
	if metadataErrors != 0 || objectErrors != 0 {
		t.Fatalf("a page with no error counters invented values: metadata=%d object=%d", metadataErrors, objectErrors)
	}
}

// A scrape failure is represented by mount health, never by an invented value.
func TestMountErrorScrapeInventsNothingOnFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	if m, o, _, _, _ := juicefsScrapeMountErrorsAt(srv.URL); m != 0 || o != 0 {
		t.Fatalf("a 503 produced values: metadata=%d object=%d", m, o)
	}
	if m, o, _, _, _ := juicefsScrapeMountErrorsAt("http://127.0.0.1:1/metrics"); m != 0 || o != 0 {
		t.Fatalf("an unreachable listener produced values: metadata=%d object=%d", m, o)
	}
	// The tenant counts reach millions on a working filesystem, so zero is not
	// an innocent default for them the way it is for an error counter: the
	// heartbeat would publish a counter RESET on the one beat the local
	// listener refused, and `rate()` would bill the whole accumulated total as
	// a single-scrape spike. -1 is what tells the caller to omit them instead.
	for name, url := range map[string]string{"503": srv.URL, "unreachable": "http://127.0.0.1:1/metrics"} {
		if _, _, f, m, o := juicefsScrapeMountErrorsAt(url); f != -1 || m != -1 || o != -1 {
			t.Fatalf("%s reported tenant ops as measured: fuse=%d meta=%d object=%d", name, f, m, o)
		}
	}
}

// metadataOps counts only the agent's own control calls, so a filesystem under
// heavy guest load and one doing nothing reported the same number and tenant
// load was invisible. These three histogram counts are the series that actually
// move with guest I/O; they must be summed across every label set, because the
// client emits one series per operation name.
func TestTheScrapeCountsTenantOpsAcrossEveryLabelSet(t *testing.T) {
	page := strings.Join([]string{
		`juicefs_fuse_ops_durations_histogram_seconds_count{mp="/jfs",op="read"} 120`,
		`juicefs_fuse_ops_durations_histogram_seconds_count{mp="/jfs",op="write"} 80`,
		`juicefs_meta_ops_durations_histogram_seconds_count{mp="/jfs",method="lookup"} 45`,
		`juicefs_meta_ops_durations_histogram_seconds_count{mp="/jfs",method="getattr"} 5`,
		`juicefs_object_request_durations_histogram_seconds_count{method="GET"} 7`,
		`juicefs_blockcache_read_hist_seconds_count{mp="/jfs"} 999`,
		"",
	}, "\n")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(page))
	}))
	defer srv.Close()
	_, _, fuseOps, metaOps, objectRequests := juicefsScrapeMountErrorsAt(srv.URL)
	if fuseOps != 200 {
		t.Fatalf("fuse ops not summed across label sets: got %d want 200", fuseOps)
	}
	if metaOps != 50 {
		t.Fatalf("meta ops not summed across label sets: got %d want 50", metaOps)
	}
	if objectRequests != 7 {
		t.Fatalf("object requests wrong: got %d want 7", objectRequests)
	}
}

// THE BOUNDARY THE OTHER BATCH TESTS CANNOT SEE.
//
// Every other test of this feature simulates the host's RESPONSE. None of them
// decode the host's REQUEST, so a payload the control plane really sends but
// the host cannot parse looked green from both sides: the control plane
// dispatched happily and the tests asserted on results the host would never
// have produced, because the batch failed before a single volume was measured.
//
// `volumes.generation` is an integer column, so the control plane serialises
// `1`, not `"1"`. juicefsVolumeRequest has accepted both spellings through
// juicefsCanonicalDecimal since it was written; the batch entry had to as well.
func TestTheBatchDecodesTheGenerationTheControlPlaneActuallySends(t *testing.T) {
	const asNumber = `{"batchId":"jfub_1","version":1,"organizationId":"org_1","namespaceFingerprint":"f",
		"entries":[{"operationId":"jfop_1","volumeId":"vol_1","quotaBytes":1073741824,"inodeQuota":10000,"volumeGeneration":1}]}`
	var batch juicefsUsageBatchRequest
	if err := json.Unmarshal([]byte(asNumber), &batch); err != nil {
		t.Fatalf("the payload the control plane sends does not decode: %v", err)
	}
	if got := batch.Entries[0].VolumeGeneration; got != "1" {
		t.Fatalf("generation decoded as %q, want \"1\"", got)
	}

	// And the string spelling stays accepted, so a mixed fleet cannot be broken
	// by whichever shape a given control plane happens to emit.
	const asString = `{"batchId":"jfub_1","version":1,"organizationId":"org_1","namespaceFingerprint":"f",
		"entries":[{"operationId":"jfop_1","volumeId":"vol_1","quotaBytes":1,"inodeQuota":1,"volumeGeneration":"7"}]}`
	var stringly juicefsUsageBatchRequest
	if err := json.Unmarshal([]byte(asString), &stringly); err != nil {
		t.Fatalf("the string spelling stopped decoding: %v", err)
	}
	if got := stringly.Entries[0].VolumeGeneration; got != "7" {
		t.Fatalf("generation decoded as %q, want \"7\"", got)
	}

	// Garbage is still refused rather than silently becoming a generation.
	for _, bad := range []string{`"1.5"`, `"abc"`, `{"a":1}`, `[1]`} {
		payload := `{"batchId":"b","version":1,"organizationId":"o","namespaceFingerprint":"f",
			"entries":[{"operationId":"op","volumeId":"v","quotaBytes":1,"inodeQuota":1,"volumeGeneration":` + bad + `}]}`
		var refused juicefsUsageBatchRequest
		if err := json.Unmarshal([]byte(payload), &refused); err == nil {
			t.Fatalf("generation %s was accepted", bad)
		}
	}
}
