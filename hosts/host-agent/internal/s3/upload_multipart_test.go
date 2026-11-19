package s3

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// A fake S3 that speaks just enough multipart to prove the upload loop.
//
// It REASSEMBLES the parts and compares the result to the source file rather
// than trusting part count or byte totals, because the failure this guards
// against is silent: a retried part that re-sent a partially drained reader
// stores a SHORT part, CompleteMultipartUpload accepts it without complaint, and
// the corruption is only discovered when someone restores the archive.
type fakeMultipartS3 struct {
	t *testing.T

	mu             sync.Mutex
	parts          map[int][]byte
	putCount       map[int]int // part number -> how many times it was PUT
	hangNext       map[int]int // part number -> how many more times to stall past the part deadline
	aborted        bool
	complete       bool
	createCount    int
	createFailures int
	createStatus   int
	createStalls   int
	// partOutageUntil: every part PUT before this answers 500 InternalError.
	partOutageUntil time.Time

	// headSizeOverride, when >= 0, is the size HEAD reports instead of the real
	// one — how a test stages object storage holding less than it was sent.
	headSizeOverride int
}

// stallBeyondPartDeadline is comfortably longer than the shrunken part deadline
// shrinkUploadKnobs installs, and short enough that a stalled handler cannot
// hold the test server open for long.
const stallBeyondPartDeadline = 3 * time.Second

func newFakeMultipartS3(t *testing.T) *fakeMultipartS3 {
	return &fakeMultipartS3{
		t:                t,
		parts:            map[int][]byte{},
		putCount:         map[int]int{},
		hangNext:         map[int]int{},
		headSizeOverride: -1,
	}
}

// object concatenates the stored parts in part-number order — the same thing
// real S3 does at CompleteMultipartUpload.
func (f *fakeMultipartS3) object() []byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	nums := make([]int, 0, len(f.parts))
	for n := range f.parts {
		nums = append(nums, n)
	}
	sort.Ints(nums)
	var out []byte
	for _, n := range nums {
		out = append(out, f.parts[n]...)
	}
	return out
}

func (f *fakeMultipartS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	switch {
	case r.Method == http.MethodPost && q.Has("uploads"):
		f.mu.Lock()
		f.createCount++
		fail := f.createCount <= f.createFailures
		status := f.createStatus
		stall := f.createCount <= f.createStalls
		f.mu.Unlock()
		if stall {
			select {
			case <-r.Context().Done():
			case <-time.After(stallBeyondPartDeadline):
			}
			return
		}
		if fail {
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(status)
			io.WriteString(w, "<html><body><h1>408 Request Time-out</h1>Your browser didn't send a complete request in time.</body></html>")
			return
		}
		io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?>`+
			`<InitiateMultipartUploadResult><Bucket>backups</Bucket><Key>k</Key>`+
			`<UploadId>upload-1</UploadId></InitiateMultipartUploadResult>`)

	case r.Method == http.MethodPut && q.Has("partNumber"):
		num, _ := strconv.Atoi(q.Get("partNumber"))
		f.mu.Lock()
		f.putCount[num]++
		hang := f.hangNext[num] > 0
		if hang {
			f.hangNext[num]--
		}
		outage := time.Now().Before(f.partOutageUntil)
		f.mu.Unlock()
		if outage {
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusInternalServerError)
			io.WriteString(w, `<Error><Code>InternalError</Code><Message>We encountered an internal error.</Message></Error>`)
			return
		}
		if hang {
			// Stall past the part deadline. A DEADLINE, not a 5xx: minio-go
			// retries 5xx inside a single PutObjectPart call, so injecting one
			// would measure minio's retry rather than ours — and a stalled part
			// is the failure that actually happened in prod.
			//
			// Bounded rather than a bare <-r.Context().Done(): a client that
			// abandons a request mid-body does not reliably cancel the server's
			// request context, and httptest's Close waits for every handler, so
			// an unbounded stall hangs the test rather than the upload.
			select {
			case <-r.Context().Done():
			case <-time.After(stallBeyondPartDeadline):
			}
			return
		}
		body, err := readAWSBody(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		f.mu.Lock()
		f.parts[num] = body
		f.mu.Unlock()
		w.Header().Set("ETag", fmt.Sprintf(`"etag-%d"`, num))
		w.WriteHeader(http.StatusOK)

	case r.Method == http.MethodPost && q.Has("uploadId"):
		f.mu.Lock()
		f.complete = true
		f.mu.Unlock()
		io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?>`+
			`<CompleteMultipartUploadResult><Bucket>backups</Bucket><Key>k</Key>`+
			`<ETag>&quot;final-etag&quot;</ETag></CompleteMultipartUploadResult>`)

	case r.Method == http.MethodHead:
		// The size read-back after completion. Reports what the fake actually
		// holds, so a test can make storage disagree with the file on disk.
		obj := f.object()
		n := len(obj)
		if f.headSizeOverride >= 0 {
			n = f.headSizeOverride
		}
		w.Header().Set("Content-Length", strconv.Itoa(n))
		w.Header().Set("ETag", `"final-etag"`)
		w.Header().Set("Last-Modified", "Mon, 15 Sep 2026 18:32:22 GMT")
		w.WriteHeader(http.StatusOK)

	case r.Method == http.MethodDelete && q.Has("uploadId"):
		f.mu.Lock()
		f.aborted = true
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)

	default:
		w.WriteHeader(http.StatusOK)
	}
}

// readAWSBody returns the OBJECT bytes of a request, stripping aws-chunked
// streaming-signature framing when it is present.
//
// Over plain HTTP minio signs uploads with streaming SigV4, which wraps the
// payload in "<hex-len>;chunk-signature=…\r\n<data>\r\n" frames. A fake that
// stored the raw body would be asserting on transport framing rather than on
// the object, and would call a mangled upload correct.
func readAWSBody(r *http.Request) ([]byte, error) {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(r.Header.Get("x-amz-content-sha256"), "STREAMING-") {
		return raw, nil
	}
	var out []byte
	br := bufio.NewReader(bytes.NewReader(raw))
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			if err == io.EOF {
				return out, nil
			}
			return nil, err
		}
		header := strings.TrimRight(line, "\r\n")
		if header == "" {
			continue
		}
		sizeHex, _, _ := strings.Cut(header, ";")
		n, err := strconv.ParseInt(sizeHex, 16, 64)
		if err != nil {
			return nil, fmt.Errorf("bad chunk header %q: %w", header, err)
		}
		if n == 0 {
			return out, nil
		}
		buf := make([]byte, n)
		if _, err := io.ReadFull(br, buf); err != nil {
			return nil, err
		}
		out = append(out, buf...)
		br.ReadString('\n') // trailing CRLF
	}
}

// newTestClient points a real Client at the fake, with a part size small enough
// that a modest test file still exercises a many-part upload.
func newTestClient(t *testing.T, f *fakeMultipartS3) (*Client, func()) {
	t.Helper()
	srv := httptest.NewServer(f)
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	c, err := New(Config{
		Endpoint:  u.Host,
		Region:    "test",
		Bucket:    "backups",
		AccessKey: "ak",
		SecretKey: "sk",
		UseSSL:    false,
	})
	if err != nil {
		t.Fatal(err)
	}
	return c, srv.Close
}

// shrinkUploadKnobs makes a multi-part upload cheap enough to run in a unit
// test: 1 MiB parts and a 1-second part deadline instead of 64 MiB and 5
// minutes. The ratios that matter (many parts, a deadline a stalled part trips)
// are preserved.
func shrinkUploadKnobs(t *testing.T) {
	t.Helper()
	size, timeout, attempts := uploadPartSize, uploadPartTimeout, uploadPartAttempts
	base, maxWait := retryBase, retryCap
	uploadPartSize, uploadPartTimeout = 1<<20, time.Second
	retryBase, retryCap = time.Millisecond, 4*time.Millisecond
	t.Cleanup(func() {
		uploadPartSize, uploadPartTimeout, uploadPartAttempts = size, timeout, attempts
		retryBase, retryCap = base, maxWait
	})
}

// A ~3 s outage answering 500 to every part PUT is ridden out: each part
// waits it out over ServerRounds rounds of at most ClientAttempts sends
// instead of failing a multi-GB upload after three quick tries.
func TestUploadMultipartRidesOutAShortOutage(t *testing.T) {
	shrinkUploadKnobs(t)
	retryBase, retryCap = 250*time.Millisecond, 4*time.Second // real waits
	f := newFakeMultipartS3(t)
	f.partOutageUntil = time.Now().Add(3 * time.Second)
	c, done := newTestClient(t, f)
	defer done()
	path, want := writeTempFile(t, int(2*uploadPartSize)+11)
	if _, _, err := c.Upload(context.Background(), path, "k"); err != nil {
		t.Fatalf("upload failed through a 3 s outage: %v", err)
	}
	if !bytes.Equal(f.object(), want) {
		t.Fatal("upload corrupted bytes")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for num, n := range f.putCount {
		if n > ServerRounds*ClientAttempts {
			t.Fatalf("part %d sent %d times, want at most %d", num, n, ServerRounds*ClientAttempts)
		}
	}
}

func writeTempFile(t *testing.T, size int) (string, []byte) {
	t.Helper()
	buf := make([]byte, size)
	if _, err := rand.Read(buf); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "archive.tar.zst")
	if err := os.WriteFile(p, buf, 0o644); err != nil {
		t.Fatal(err)
	}
	return p, buf
}

// The bytes that reach object storage must be exactly the bytes on disk, with
// the parts concatenated in part-number order — not in the order the four
// concurrent workers happened to finish.
func TestUploadMultipartStoresTheFileIntact(t *testing.T) {
	shrinkUploadKnobs(t)
	f := newFakeMultipartS3(t)
	c, done := newTestClient(t, f)
	defer done()

	path, want := writeTempFile(t, int(5*uploadPartSize)+1234)
	etag, n, err := c.Upload(context.Background(), path, "k")
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if int(n) != len(want) {
		t.Fatalf("acknowledged %d bytes, file is %d", n, len(want))
	}
	if etag == "" {
		t.Fatal("no etag returned")
	}
	if got := f.object(); !bytes.Equal(got, want) {
		t.Fatalf("stored object differs from the file: %d bytes stored, %d on disk", len(got), len(want))
	}
	if !f.complete {
		t.Fatal("upload never completed")
	}
	if f.aborted {
		t.Fatal("a successful upload aborted its multipart")
	}
}

func TestUploadMultipartInitiationFailures(t *testing.T) {
	shrinkUploadKnobs(t)
	backoff := uploadCreateBackoff
	uploadCreateBackoff = time.Millisecond
	t.Cleanup(func() { uploadCreateBackoff = backoff })
	for _, tc := range []struct {
		name                    string
		status, failures, calls int
		success                 bool
	}{
		{"html-408-recovers", http.StatusRequestTimeout, 1, 2, true},
		{"html-408-exhausts-budget", http.StatusRequestTimeout, 100, ServerRounds, false},
		{"access-denied-is-permanent", http.StatusForbidden, 100, 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeMultipartS3(t)
			f.createStatus, f.createFailures = tc.status, tc.failures
			c, done := newTestClient(t, f)
			defer done()
			path, want := writeTempFile(t, int(2*uploadPartSize)+11)
			_, _, err := c.Upload(context.Background(), path, "k")
			if (err == nil) != tc.success {
				t.Fatalf("success=%v, error=%v", tc.success, err)
			}
			if f.createCount != tc.calls {
				t.Fatalf("initiation calls=%d, want %d", f.createCount, tc.calls)
			}
			if tc.success {
				if !bytes.Equal(f.object(), want) {
					t.Fatal("recovered upload corrupted bytes")
				}
			} else if f.complete || len(f.parts) != 0 || f.aborted {
				t.Fatal("failed initiation wrote parts or aborted an unowned upload")
			}
		})
	}
}

func TestUploadMultipartInitiationHonorsCancellation(t *testing.T) {
	shrinkUploadKnobs(t)
	retryBase, retryCap = 250*time.Millisecond, 4*time.Second // a wait longer than the caller's deadline
	f := newFakeMultipartS3(t)
	f.createStatus, f.createFailures = http.StatusRequestTimeout, 100
	c, done := newTestClient(t, f)
	defer done()
	path, _ := writeTempFile(t, int(2*uploadPartSize))
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	_, _, err := c.Upload(ctx, path, "k")
	if err == nil || !strings.Contains(err.Error(), "context deadline exceeded") {
		t.Fatalf("caller cancellation lost: %v", err)
	}
	if f.createCount != 1 || len(f.parts) != 0 {
		t.Fatalf("retried after caller deadline: %d", f.createCount)
	}
}

func TestUploadMultipartInitiationGetsFreshDeadline(t *testing.T) {
	shrinkUploadKnobs(t)
	timeout, backoff := uploadCreateTimeout, uploadCreateBackoff
	uploadCreateTimeout, uploadCreateBackoff = 100*time.Millisecond, time.Millisecond
	t.Cleanup(func() { uploadCreateTimeout, uploadCreateBackoff = timeout, backoff })
	f := newFakeMultipartS3(t)
	f.createStalls = 1
	c, done := newTestClient(t, f)
	defer done()
	path, want := writeTempFile(t, int(2*uploadPartSize)+11)
	if _, _, err := c.Upload(context.Background(), path, "k"); err != nil {
		t.Fatalf("initiation did not recover after its first deadline: %v", err)
	}
	if f.createCount != 2 || !bytes.Equal(f.object(), want) {
		t.Fatal("fresh initiation must complete the original bytes on its second attempt")
	}
}

// The point of the whole change: a part that fails is re-sent BY ITSELF. Before
// this, one failure anywhere discarded the entire object and the retry re-staged
// a fresh tarball and re-sent every byte — three times over, in the prod
// incident this came from.
func TestUploadMultipartRetriesOnlyTheFailedPart(t *testing.T) {
	shrinkUploadKnobs(t)
	f := newFakeMultipartS3(t)
	f.hangNext[3] = 2 // part 3 stalls twice, succeeds on its third attempt
	c, done := newTestClient(t, f)
	defer done()

	path, want := writeTempFile(t, int(5*uploadPartSize)+7)
	if _, _, err := c.Upload(context.Background(), path, "k"); err != nil {
		t.Fatalf("Upload should survive a part failing twice: %v", err)
	}
	if got := f.object(); !bytes.Equal(got, want) {
		t.Fatalf("retried upload corrupted the object: %d bytes stored, %d on disk", len(got), len(want))
	}
	if f.putCount[3] != 3 {
		t.Fatalf("part 3 was PUT %d times, want 3 (two failures + one success)", f.putCount[3])
	}
	for num, count := range f.putCount {
		if num != 3 && count != 1 {
			t.Fatalf("part %d was PUT %d times — a failure in part 3 must not re-send any other part", num, count)
		}
	}
}

// A part that cannot be sent has to take the whole upload down AND clean up
// after itself: parts left in the bucket are billed forever (S3 does not
// auto-expire failed multiparts), and they must not be left for a later attempt
// to resume, because every retry of a backup stages a different tarball.
func TestUploadMultipartAbortsWhenAPartIsUnrecoverable(t *testing.T) {
	shrinkUploadKnobs(t)
	f := newFakeMultipartS3(t)
	f.hangNext[2] = uploadPartAttempts + 1 // never succeeds
	c, done := newTestClient(t, f)
	defer done()

	path, _ := writeTempFile(t, int(4*uploadPartSize))
	_, _, err := c.Upload(context.Background(), path, "k")
	if err == nil {
		t.Fatal("Upload returned success although a part never stored")
	}
	if !strings.Contains(err.Error(), "s3.upload PUT:") {
		t.Fatalf("error %q lost the s3.upload PUT: prefix the CP fingerprints alerts on", err)
	}
	if f.putCount[2] != uploadPartAttempts {
		t.Fatalf("part 2 was tried %d times, want %d", f.putCount[2], uploadPartAttempts)
	}
	if !f.aborted {
		t.Fatal("a failed upload left its parts in the bucket")
	}
	if f.complete {
		t.Fatal("a failed upload was completed into an object")
	}
}

// Small objects keep the single-PUT path: no multipart to create, and so no
// parts that a failure could orphan.
func TestUploadSmallObjectUsesSinglePut(t *testing.T) {
	shrinkUploadKnobs(t)
	f := newFakeMultipartS3(t)
	c, done := newTestClient(t, f)
	defer done()

	path, _ := writeTempFile(t, 1024)
	if _, _, err := c.Upload(context.Background(), path, "k"); err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if len(f.putCount) != 0 {
		t.Fatalf("small object went through %d multipart PUTs, want the single-PUT path", len(f.putCount))
	}
}

// The size Upload returns must come from object storage, not from our own
// arithmetic. The caller compares it against the tarball it just proved
// readable and refuses the backup on a mismatch — a guard that can only work if
// this number is capable of disagreeing.
func TestUploadMultipartReportsTheStoredSizeNotTheSentSize(t *testing.T) {
	shrinkUploadKnobs(t)
	f := newFakeMultipartS3(t)
	c, done := newTestClient(t, f)
	defer done()

	path, want := writeTempFile(t, int(3*uploadPartSize))
	f.headSizeOverride = len(want) - 4096 // storage kept less than we sent

	_, n, err := c.Upload(context.Background(), path, "k")
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if int(n) == len(want) {
		t.Fatal("Upload reported the sent size; a short object in storage would go undetected")
	}
	if int(n) != len(want)-4096 {
		t.Fatalf("Upload reported %d bytes, want the %d storage says it holds", n, len(want)-4096)
	}
}
