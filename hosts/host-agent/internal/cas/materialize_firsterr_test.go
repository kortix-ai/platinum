package cas

import (
	"context"
	"errors"
	"fmt"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// A CANCELLED MATERIALIZE MUST NOT KILL THE HOST-AGENT PROCESS.
//
// doMaterialize collects the first chunk error in one shared variable. When that
// variable was an atomic.Value, the stores into it were not all the same
// concrete type:
//
//	chunk fetch failed   fmt.Errorf("chunk %d (%s): %w", …)   *fmt.wrapError
//	pwrite failed        fmt.Errorf("chunk %d pwrite: %w", …) *fmt.wrapError
//	ctx cancelled        ctx.Err()                            *errors.errorString
//
// and atomic.Value.CompareAndSwap panics the moment the second type arrives —
// TestFirstErr_TheTwoStoredTypesReallyAreDifferent below proves that against the
// real standard library rather than asserting it from the docs.
//
// The blast radius is what makes this worth a file of its own. The store happens
// on a chunk-worker goroutine with no recover above it, so it is not a failed
// materialize: an unrecovered panic on any goroutine takes the PROCESS down, and
// the host-agent process is the vsock control channel for every VM on the box.
// One cancelled template fetch racing one chunk error would have dropped every
// sandbox on that host off the control plane.
//
// The fan-out budget this branch adds is what makes the race reachable in the
// first place: before it, a worker could not sit blocked waiting for a slot
// while another worker was already failing.
//
// The pre-existing cancellation test (materialize_inflight_test.go) cannot see
// any of this — it drives occupyChunk, a test-local MODEL of the worker whose
// ctx.Done() branch just returns false and never touches the error variable.

// The panic is only interesting because the two stores really do have different
// dynamic types. Assert that against the actual stdlib, so this file cannot be
// "fixed" by making both sides bare errors and quietly reopening the hole.
func TestFirstErr_TheTwoStoredTypesReallyAreDifferent(t *testing.T) {
	wrapped := fmt.Errorf("chunk %d (%s): %w", 3, "abc", errors.New("boom"))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	bare := ctx.Err()

	if fmt.Sprintf("%T", wrapped) == fmt.Sprintf("%T", bare) {
		t.Fatalf("both stores are %T — this test has drifted from the call sites", wrapped)
	}

	var v atomic.Value
	v.CompareAndSwap(nil, wrapped)
	func() {
		defer func() {
			if r := recover(); r == nil {
				t.Fatal("atomic.Value.CompareAndSwap accepted an inconsistently typed value: " +
					"the premise of this file is gone, re-derive it before deleting anything")
			}
		}()
		v.CompareAndSwap(nil, bare)
	}()
}

// The structural half: nothing FAILS when the accumulator goes back to
// atomic.Value. Every materialize that is neither cancelled nor failing keeps
// working, and the one that hits both takes the box down — which is why the
// shape has to be pinned rather than left to review.
func TestFirstErr_AccumulatorIsTypedAndCannotPanic(t *testing.T) {
	src := stripLineComments(readSelfSource(t, "materialize.go"))
	fn := sliceBetween(src, "func (m *Materializer) doMaterialize(", "\n}\n")
	if fn == "" {
		t.Fatal("doMaterialize not found — this guard has drifted")
	}
	if !strings.Contains(fn, "var firstErr atomic.Pointer[error]") {
		t.Fatal("firstErr is not an atomic.Pointer[error] — an atomic.Value accumulator " +
			"panics as soon as two stores disagree on concrete type, and that panic kills " +
			"the host-agent process, not just the materialize")
	}
	if strings.Contains(fn, "firstErr.CompareAndSwap(nil, ctx.Err())") {
		t.Fatal("ctx.Err() is stored raw again — *errors.errorString against the " +
			"*fmt.wrapError the chunk paths store")
	}
}

// THE REAL PATH. One materialize, a chunk that cannot be fetched, and a cancel
// while other workers are still queued for a host slot — so the *fmt.wrapError
// store and the ctx.Err() store both happen in one call.
//
// On the pre-fix tree this does not report a failure: it panics on a chunk
// worker and the test BINARY dies ("compare and swap of inconsistently typed
// value into Value"), which is precisely the production behaviour under test.
func TestFirstErr_CancelDuringAChunkFailureDoesNotPanic(t *testing.T) {
	const chunkSize = 512
	// More chunks than the budget, so workers are certain to be queued on
	// materializeInflight at the moment the cancel lands.
	chunks := 4 * defaultParallelism

	// A slow endpoint keeps workers in flight long enough to overlap the cancel.
	fake := &fakeS3{bucket: "cas-test", objs: map[string][]byte{}, delay: 20 * time.Millisecond}
	srv := httptest.NewServer(fake)
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse test server url: %v", err)
	}
	mc, err := minio.New(u.Host, &minio.Options{
		Creds:        credentials.NewStaticV4("test", "testtest", ""),
		Secure:       false,
		Region:       "us-east-1",
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatalf("minio new: %v", err)
	}

	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "chunks"))
	const prefix = "test-prefix"
	const tpl = "tpl-firsterr"
	key := ManifestKey(prefix, tpl)
	publishSmallChunks(t, fake, prefix, key, 0x5A, chunks, chunkSize)

	// Delete one chunk's object AFTER publishing the manifest: that worker gets
	// a genuine fetch failure and stores the *fmt.wrapError, whatever the ctx is
	// doing. Read the sha back out of the published manifest rather than
	// recomputing it, so this cannot drift from publishSmallChunks.
	fake.mu.Lock()
	manBody := fake.objs[key]
	fake.mu.Unlock()
	man, err := DecodeManifest(manBody)
	if err != nil {
		t.Fatalf("decode published manifest: %v", err)
	}
	fake.del(ChunkKey(prefix, man.Chunks[1]))

	m := NewMaterializer(mc, fake.bucket, prefix)
	stub := &statStub{fn: alwaysETag("etag-current")}
	m.statObject = stub.stat

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- m.MaterializeFrom(ctx, fake.bucket, tpl, key,
			filepath.Join(dir, tpl+".ext4"), int64(chunks*chunkSize))
	}()

	// Cancel once the call is genuinely mid-flight, i.e. workers are holding
	// host slots. Both stores are then live at the same time.
	deadline := time.After(10 * time.Second)
	for len(materializeInflight) == 0 {
		select {
		case err := <-done:
			t.Fatalf("materialize finished before it could be cancelled: %v", err)
		case <-deadline:
			t.Fatal("no chunk worker ever took a host slot")
		default:
			time.Sleep(time.Millisecond)
		}
	}
	cancel()

	select {
	case err := <-done:
		// WHICH error is deliberately not asserted: the two stores race by
		// construction and either winning is correct. That it RETURNS one, on
		// this goroutine, instead of killing the process, is the whole point.
		if err == nil {
			t.Fatal("want an error from a cancelled materialize with a failing chunk")
		}
	case <-time.After(30 * time.Second):
		t.Fatal("cancelled materialize never returned")
	}

	// The budget must come back, or the next materialize on this host inherits
	// a permanently smaller one.
	waitForDrain := time.After(10 * time.Second)
	for len(materializeInflight) != 0 {
		select {
		case <-waitForDrain:
			t.Fatalf("%d slot(s) leaked after a cancelled materialize", len(materializeInflight))
		default:
			time.Sleep(time.Millisecond)
		}
	}
}
