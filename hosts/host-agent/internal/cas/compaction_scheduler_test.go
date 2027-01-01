package cas

import (
	"context"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// The compaction tests exercise the feature itself; production enables it per host.
func init() { _ = os.Setenv("PT_TEMPLATE_COMPACTION", "1") }

func TestScheduleExistingFragmentedTemplateCompactsExactlyOnceConcurrently(t *testing.T) {
	m := NewMaterializer(nil, "", "")
	m.fileExtents = func(string) (int, error) { return compactionExtentThreshold + 1, nil }
	started := make(chan struct{})
	release := make(chan struct{})
	finished := make(chan struct{})
	var calls atomic.Int32
	m.compactFile = func(context.Context, string, func() (bool, func())) (compactionResult, error) {
		if calls.Add(1) == 1 {
			close(started)
		}
		<-release
		close(finished)
		return compactionResult{extentsBefore: compactionExtentThreshold + 1, extentsAfter: 1}, nil
	}

	const path = "/templates/existing/rootfs.ext4"
	m.ScheduleTemplateCompaction("existing", path)
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("fragmented existing template was not compacted")
	}

	var callers sync.WaitGroup
	for i := 0; i < 64; i++ {
		callers.Add(1)
		go func() {
			defer callers.Done()
			m.ScheduleTemplateCompaction("existing", path)
		}()
	}
	callers.Wait()
	close(release)
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("background compaction did not finish")
	}
	waitForCompactionDone(t, m, path)

	// A later create in the same agent lifetime must not rewrite the inode again.
	m.ScheduleTemplateCompaction("existing", path)
	if got := calls.Load(); got != 1 {
		t.Fatalf("compactions = %d, want exactly 1", got)
	}
}

func TestScheduleExistingContiguousTemplateSkipsCompaction(t *testing.T) {
	m := NewMaterializer(nil, "", "")
	counted := make(chan struct{})
	m.fileExtents = func(string) (int, error) {
		close(counted)
		return 1, nil
	}
	var calls atomic.Int32
	m.compactFile = func(context.Context, string, func() (bool, func())) (compactionResult, error) {
		calls.Add(1)
		return compactionResult{}, nil
	}

	const path = "/templates/contiguous/rootfs.ext4"
	m.ScheduleTemplateCompaction("contiguous", path)
	select {
	case <-counted:
	case <-time.After(time.Second):
		t.Fatal("contiguous existing template was not inspected")
	}
	waitForCompactionDone(t, m, path)
	m.ScheduleTemplateCompaction("contiguous", path)
	if got := calls.Load(); got != 0 {
		t.Fatalf("contiguous template compacted %d times, want 0", got)
	}
}

func TestScheduleTemplateCompactionReturnsImmediately(t *testing.T) {
	m := NewMaterializer(nil, "", "")
	inspectStarted := make(chan struct{})
	releaseInspect := make(chan struct{})
	m.fileExtents = func(string) (int, error) {
		close(inspectStarted)
		<-releaseInspect
		return 1, nil
	}

	returned := make(chan struct{})
	go func() {
		m.ScheduleTemplateCompaction("existing", "/templates/existing/rootfs.ext4")
		close(returned)
	}()
	select {
	case <-returned:
	case <-time.After(100 * time.Millisecond):
		t.Fatal("spawn-path scheduling blocked on background work")
	}
	select {
	case <-inspectStarted:
	case <-time.After(time.Second):
		t.Fatal("background worker did not inspect the template")
	}
	close(releaseInspect)
}

func TestTemplateCompactionWorkerRunsOneAtATime(t *testing.T) {
	m := NewMaterializer(nil, "", "")
	m.fileExtents = func(string) (int, error) { return compactionExtentThreshold + 1, nil }
	release := make(chan struct{})
	started := make(chan struct{}, compactionQueueSize)
	var active atomic.Int32
	var maxActive atomic.Int32
	m.compactFile = func(context.Context, string, func() (bool, func())) (compactionResult, error) {
		n := active.Add(1)
		for old := maxActive.Load(); n > old && !maxActive.CompareAndSwap(old, n); old = maxActive.Load() {
		}
		started <- struct{}{}
		<-release
		active.Add(-1)
		return compactionResult{extentsBefore: compactionExtentThreshold + 1, extentsAfter: 1}, nil
	}

	for i := 0; i < 8; i++ {
		m.ScheduleTemplateCompaction("template", string(rune('a'+i)))
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("compaction worker did not start")
	}
	select {
	case <-started:
		t.Fatal("two template compactions ran concurrently")
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	waitForCompactionDone(t, m, "h")
	if got := maxActive.Load(); got != 1 {
		t.Fatalf("max concurrent compactions = %d, want 1", got)
	}
}

func waitForCompactionDone(t *testing.T, m *Materializer, path string) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		m.compactionMu.Lock()
		job := m.compacting[path]
		done := job != nil && job.done
		m.compactionMu.Unlock()
		if done {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("compaction scheduler did not record completion")
}

// Default off: an agent without PT_TEMPLATE_COMPACTION=1 must never touch a
// template file, so the feature can be canaried host by host.
func TestTemplateCompactionIsOffUnlessEnabled(t *testing.T) {
	t.Setenv("PT_TEMPLATE_COMPACTION", "")
	if compactionEnabled() {
		t.Fatal("compaction enabled without PT_TEMPLATE_COMPACTION=1")
	}
	m := &Materializer{compacting: make(map[string]*compactionJob)}
	m.ScheduleTemplateCompaction("tpl_off", "/nonexistent/rootfs.ext4")
	if len(m.compacting) != 0 {
		t.Fatalf("scheduling with the feature off queued work: %v", m.compacting)
	}
}

// Only a template's own cached rootfs is compacted. template.patch rewrites its
// scratch copy in place right after materializing it, so that file must never be
// queued: compacting it races debugfs and e2fsck (see compactsAfterPublish).
func TestCompactsAfterPublishOnlyTemplateCache(t *testing.T) {
	for _, c := range []struct {
		labels chunkclass.Labels
		want   bool
	}{
		{chunkclass.Labels{Class: chunkclass.Template, Cause: chunkclass.CauseCreate}, true},
		{chunkclass.Labels{Class: chunkclass.Template, Cause: chunkclass.CauseWarm}, true},
		{chunkclass.Labels{Class: chunkclass.Template}, true},
		{chunkclass.Labels{Class: chunkclass.Template, Cause: chunkclass.CausePatch}, false},
		{chunkclass.Labels{Class: chunkclass.SnapRootfs, Cause: chunkclass.CauseCreate}, false},
		{chunkclass.Labels{}, false},
	} {
		if got := compactsAfterPublish(chunkclass.With(context.Background(), c.labels)); got != c.want {
			t.Errorf("compactsAfterPublish(%+v) = %v, want %v", c.labels, got, c.want)
		}
	}
}

// End to end through a real materialize: the patch's scratch publish queues
// nothing and never reaches compactFile. The same publish for a create does
// (TestMaterializeCompactsTemplateInBackgroundAtomically), so this is the cause
// label alone deciding.
func TestPatchScratchMaterializeIsNeverCompacted(t *testing.T) {
	r := newRig(t, "tpl_patch_scratch")
	blob, _ := zeroChunkContent()
	r.publish(blob)
	r.stub.fn = alwaysETag(r.fake.etagOf(r.manifest))
	var calls atomic.Int32
	r.m.fileExtents = func(string) (int, error) { return compactionExtentThreshold + 1, nil }
	r.m.compactFile = func(context.Context, string, func() (bool, func())) (compactionResult, error) {
		calls.Add(1)
		return compactionResult{extentsBefore: compactionExtentThreshold + 1, extentsAfter: 1}, nil
	}

	ctx := chunkclass.With(context.Background(), chunkclass.Labels{Class: chunkclass.Template, Cause: chunkclass.CausePatch})
	if err := r.m.MaterializeFrom(ctx, r.bucket, r.tplID, r.manifest, r.rootfs, int64(len(blob))); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	// The enqueue runs in materializeFrom's defer, before it returns, so an entry
	// would already be here.
	r.m.compactionMu.Lock()
	queued := len(r.m.compacting)
	r.m.compactionMu.Unlock()
	if queued != 0 {
		t.Fatalf("patch scratch publish queued %d compaction job(s), want 0", queued)
	}
	time.Sleep(50 * time.Millisecond)
	if got := calls.Load(); got != 0 {
		t.Fatalf("compactFile ran %d time(s) on the patch scratch file, want 0", got)
	}
}
