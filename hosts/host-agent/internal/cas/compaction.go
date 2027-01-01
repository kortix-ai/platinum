package cas

import (
	"context"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

const (
	compactionExtentThreshold = 64
	compactionQueueSize       = 16
)

type compactionResult struct {
	extentsBefore int
	extentsAfter  int
	bytes         int64
	skipped       string
}

type compactFileFunc func(context.Context, string, func() (bool, func())) (compactionResult, error)

type compactionJob struct {
	pending    bool
	done       bool
	templateID string
	rootfsPath string
	lowerIO    func() (bool, func())
}

// ScheduleTemplateCompaction is the spawn-path hook for templates which were
// already on disk when this agent started. Measured hot templates had ~6,500
// extents and made every create spend ~350 ms in FICLONE; the enqueue must stay
// off that path, so a full queue deliberately drops the request for a later
// create to retry.
func (m *Materializer) ScheduleTemplateCompaction(templateID, rootfsPath string) {
	m.enqueueTemplateCompaction(templateID, rootfsPath, nil, false)
}

// startTemplateCompaction runs after doMaterialize has published and released
// the per-path flight. Enqueuing here records a newly published generation even
// if this path was already checked or compacted during this agent lifetime.
func (m *Materializer) startTemplateCompaction(templateID, rootfsPath string, lowerIO func() (bool, func())) {
	m.enqueueTemplateCompaction(templateID, rootfsPath, lowerIO, true)
}

// compactsAfterPublish reports whether a finished materialize queues the file it
// published for compaction. Only a template's own cached rootfs qualifies.
//
// template.patch materializes its source into a private scratch file and then
// rewrites that file in place with debugfs and e2fsck. Compacting it copies the
// file while those writes land and renames the copy over the path, so a write
// that lands after its range was verified would ship the new template without
// its patch. Prod, 7 days to 2026-11-14: 18 patch scratch files were queued, 16
// were stopped only by the byte verification ("failed at offset 0"), none were
// useful, and each one read and wrote up to 20 GiB for a file deleted seconds later.
func compactsAfterPublish(ctx context.Context) bool {
	l := chunkclass.From(ctx)
	return l.Class == chunkclass.Template && l.Cause != chunkclass.CausePatch
}

// compactionEnabled gates the feature per host so it can roll out canary-first:
// PT_TEMPLATE_COMPACTION=1 in /etc/platinum/host.env turns it on (read at each
// enqueue, so flipping it needs only an agent restart). Default off.
var compactionEnabled = func() bool { return os.Getenv("PT_TEMPLATE_COMPACTION") == "1" }

func (m *Materializer) enqueueTemplateCompaction(templateID, rootfsPath string, lowerIO func() (bool, func()), force bool) {
	if !compactionEnabled() {
		return
	}
	m.compactionMu.Lock()
	if job := m.compacting[rootfsPath]; job != nil {
		if force {
			if job.done {
				delete(m.compacting, rootfsPath)
			} else {
				// If a new generation publishes while the old generation is being
				// compacted, its inode guard makes the old attempt abort. Remember the
				// publication so the new inode still gets its own rewrite.
				job.pending = true
				job.templateID = templateID
				job.lowerIO = lowerIO
				m.compactionMu.Unlock()
				log.Printf("[cas] compact template=%s outcome=skipped reason=already_scheduled extents_before=-1 extents_after=-1 path=%s", templateID, rootfsPath)
				return
			}
		} else {
			done := job.done
			m.compactionMu.Unlock()
			// Every create of a template calls the spawn hook; once its file has been
			// handled this agent lifetime the hook is a silent no-op, or a hot host
			// would log one line per create (~1,900 a day on a prod host).
			if !done {
				log.Printf("[cas] compact template=%s outcome=skipped reason=already_scheduled extents_before=-1 extents_after=-1 path=%s", templateID, rootfsPath)
			}
			return
		}
	}
	job := &compactionJob{templateID: templateID, rootfsPath: rootfsPath, lowerIO: lowerIO}
	m.compacting[rootfsPath] = job
	m.compactionOnce.Do(func() { go m.compactionWorker() })
	select {
	case m.compactionQ <- job:
		m.compactionMu.Unlock()
		log.Printf("[cas] compact template=%s outcome=scheduled extents_before=-1 extents_after=-1 path=%s", templateID, rootfsPath)
		return
	default:
		delete(m.compacting, rootfsPath)
		m.compactionMu.Unlock()
		log.Printf("[cas] compact template=%s outcome=skipped reason=queue_full extents_before=-1 extents_after=-1 path=%s", templateID, rootfsPath)
	}
}

func (m *Materializer) compactionWorker() {
	for job := range m.compactionQ {
		m.runTemplateCompaction(job)
	}
}

func (m *Materializer) runTemplateCompaction(job *compactionJob) {
	m.compactionMu.Lock()
	templateID, rootfsPath, lowerIO := job.templateID, job.rootfsPath, job.lowerIO
	m.compactionMu.Unlock()
	result := compactionResult{extentsBefore: -1, extentsAfter: -1}
	var compactErr error
	func() {
		started := time.Now()
		defer func() {
			if recovered := recover(); recovered != nil {
				compactErr = fmt.Errorf("panic: %v", recovered)
			}
			outcome := "finished"
			detail := ""
			switch {
			case result.skipped != "":
				outcome = "skipped"
				detail = " reason=" + result.skipped
			case compactErr != nil:
				outcome = "failed"
				detail = " err=" + compactErr.Error()
			}
			log.Printf("[cas] compact template=%s outcome=%s extents_before=%d extents_after=%d bytes=%d elapsed_ms=%d path=%s%s",
				templateID, outcome, result.extentsBefore, result.extentsAfter, result.bytes,
				time.Since(started).Milliseconds(), rootfsPath, detail)

		}()

		m.mu.Lock()
		materializing := m.inflight[rootfsPath] != nil
		m.mu.Unlock()
		if materializing {
			result.skipped = "materializing"
			return
		}
		extents, err := m.fileExtents(rootfsPath)
		if err != nil {
			compactErr = fmt.Errorf("count extents: %w", err)
			return
		}
		result.extentsBefore = extents
		if extents <= compactionExtentThreshold {
			result.extentsAfter = extents
			result.skipped = fmt.Sprintf("contiguous threshold=%d", compactionExtentThreshold)
			return
		}

		// Background materializes already provide the package's existing
		// LowerIOPriority callback. Foreground creates do not, so use the same
		// callback shape with the package-local idle-class implementation: this
		// rewrite must yield to guest boot I/O even though its materialize did not.
		if lowerIO == nil {
			lowerIO = lowerCompactionIOPriority
		}
		result, compactErr = m.compactFile(context.Background(), rootfsPath, lowerIO)
	}()

	m.compactionMu.Lock()
	var next *compactionJob
	nextTemplateID := ""
	queueFull := false
	if job.pending {
		next = &compactionJob{templateID: job.templateID, rootfsPath: rootfsPath, lowerIO: job.lowerIO}
		nextTemplateID = next.templateID
		m.compacting[rootfsPath] = next
		select {
		case m.compactionQ <- next:
		default:
			delete(m.compacting, rootfsPath)
			queueFull = true
		}
	} else {
		if compactErr == nil && (result.skipped == "" || strings.HasPrefix(result.skipped, "contiguous")) {
			job.done = true
		} else {
			delete(m.compacting, rootfsPath)
		}
	}
	m.compactionMu.Unlock()
	if next != nil {
		if queueFull {
			log.Printf("[cas] compact template=%s outcome=skipped reason=queue_full extents_before=-1 extents_after=-1 path=%s", nextTemplateID, rootfsPath)
		} else {
			log.Printf("[cas] compact template=%s outcome=scheduled extents_before=-1 extents_after=-1 path=%s", nextTemplateID, rootfsPath)
		}
	}
}
