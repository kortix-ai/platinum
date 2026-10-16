//go:build linux

package vold

import (
	"context"
	"log"
	"sync"
	"time"
)

// The drive change log, writer side. A drive mount whose policy has DriveLog
// appends each durable commit's own ordinary file changes (IndexResult
// LogChanges) to the volume's log on the control plane, which hands them to
// the volume's other mounts at once. The merge still folds the same commit
// into head as before: the log only gets the change there sooner.
//
//   - Two appends per commit. The entries a receiver applies from the entry
//     alone (LogChange.SelfContained: a small file with its bytes inline, a
//     removal, a folder made or removed) go as soon as the index is built,
//     while the blocks still upload: the control plane stores them
//     durably and takes them before it has recorded the commit. The rest
//     go after SubmitCommit answered, never before: the commit's blocks are
//     in S3 by then (a commit with fast-acked blocks still pending in L1/L2
//     gets no second append, the merge carries it), so a receiver never
//     reads a version that could still be lost. The second append names
//     every entry again, without data: the control plane keys entries by
//     commit and path, so the first append's rows stay as they were.
//   - In commit order, one append at a time per mount: a later commit's
//     entry for a path never gets a lower log position than an earlier one.
//   - Retried through a control plane restart (driveLogRetry, ~30 s); a
//     retry after a lost answer adds nothing twice. A request the control
//     plane refused (a 4xx: malformed, too large, a mount or commit it does
//     not take) gets the same answer again: never retried.
//   - Never blocks or fails the commit. An append that gives up only costs
//     the receivers the merge's latency.

var driveLogRetry = []time.Duration{200 * time.Millisecond, time.Second, 2 * time.Second, 3 * time.Second,
	4 * time.Second, 5 * time.Second, 5 * time.Second, 5 * time.Second, 5 * time.Second}

// driveLogQueueMax bounds a mount's waiting appends (a control plane away
// for long while the mount keeps committing): past it new ones are dropped
// and the merge carries them.
const driveLogQueueMax = 256

type driveLogQueue struct {
	mu      sync.Mutex
	jobs    []DriveLogReq
	running bool
}

func (d *Daemon) driveLogQ(mountID string) *driveLogQueue {
	v, _ := d.driveLogQs.LoadOrStore(mountID, &driveLogQueue{})
	return v.(*driveLogQueue)
}

// queueDriveLog appends r for mountID behind the mount's earlier appends.
func (d *Daemon) queueDriveLog(mountID string, r DriveLogReq) {
	cp, ok := d.cfg.CP.(DriveLogCP)
	if !ok || len(r.Entries) == 0 {
		return
	}
	q := d.driveLogQ(mountID)
	q.mu.Lock()
	if len(q.jobs) >= driveLogQueueMax {
		q.mu.Unlock()
		log.Printf("[vold] %s drive log: commit %s: %d appends waiting: %d entries not appended (the merge carries them)", mountID, r.Commit.CommitID, driveLogQueueMax, len(r.Entries))
		return
	}
	q.jobs = append(q.jobs, r)
	if q.running {
		q.mu.Unlock()
		return
	}
	q.running = true
	q.mu.Unlock()
	go func() {
		for {
			q.mu.Lock()
			if len(q.jobs) == 0 {
				q.running = false
				q.mu.Unlock()
				return
			}
			job := q.jobs[0]
			q.jobs = q.jobs[1:]
			q.mu.Unlock()
			t0 := time.Now()
			var err error
			for i := 0; ; i++ {
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				err = cp.AppendDriveLog(ctx, mountID, job)
				cancel()
				if err == nil || i >= len(driveLogRetry) || driveLogRefused(err) {
					break
				}
				time.Sleep(driveLogRetry[i])
			}
			if err != nil {
				log.Printf("[vold] %s drive log: commit %s: %d entries not appended (the merge carries them): %v", mountID, job.Commit.CommitID, len(job.Entries), err)
				continue
			}
			log.Printf("[vold] %s drive log: commit %s appended %d entries in %s", mountID, job.Commit.CommitID, len(job.Entries), time.Since(t0).Round(time.Millisecond))
		}
	}()
}

// driveLogRefused: the control plane answered and refused the request itself
// (a 4xx other than a timeout or a rate limit). Sending it again changes
// nothing.
func driveLogRefused(err error) bool {
	st := httpStatus(err)
	return st >= 400 && st < 500 && st != 408 && st != 429
}
