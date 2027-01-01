//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// The inline commit (policy.inlineMeta) sends a commit's metadata with
// its head CAS: image.json, the new map segments, the new index pages and
// index.bin. The control plane keeps them in Postgres, and serves them to
// readers (GET vol/meta) until they are in S3. Putting them there is this
// host's job right after the ack: each commit leaves metapending/<commitId>
// behind the CAS, a flusher uploads it and reports meta-flushed, and a
// daemon restart finds the file and flushes it again. A host that is gone
// for good leaves it to the control plane's reconciler.

type metaPending struct {
	OrgID    string       `json:"orgId"`
	VolumeID string       `json:"volumeId"`
	CommitID string       `json:"commitId"`
	Meta     []MetaObject `json:"meta"`
}

func (d *Daemon) metaPendingPath(commitID string) string {
	return filepath.Join(d.cfg.DataDir, "metapending", commitID+".json")
}

// saveMetaPending keeps a commit's inline metadata until it is in S3. No
// fsync: a daemon crash keeps the page cache, and a host reset leaves the
// flush to the control plane.
func (d *Daemon) saveMetaPending(p metaPending) error {
	if err := validID(p.CommitID); err != nil {
		return err
	}
	b, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return writeFile(d.metaPendingPath(p.CommitID), b)
}

func (d *Daemon) dropMetaPending(commitID string) {
	_ = os.Remove(d.metaPendingPath(commitID))
}

// queueMetaFlush hands a saved commit to the flushers.
func (d *Daemon) queueMetaFlush(commitID string) {
	select {
	case d.metaQ <- commitID:
	default:
		go func() {
			select {
			case d.metaQ <- commitID:
			case <-d.ctx.Done():
			}
		}()
	}
}

// requeueMetaFlush resumes the flushes a previous daemon left.
func (d *Daemon) requeueMetaFlush() {
	ents, _ := os.ReadDir(filepath.Join(d.cfg.DataDir, "metapending"))
	for _, e := range ents {
		if id, ok := strings.CutSuffix(e.Name(), ".json"); ok && validID(id) == nil {
			d.metaStale.Store(id, true)
			d.queueMetaFlush(id)
		}
	}
}

// metaFlushMaxAttempts bounds the retries of one commit's flush (about
// 20 minutes with the backoff below).
const metaFlushMaxAttempts = 60

// metaFlushLoop uploads saved commits' metadata and reports it flushed.
func (d *Daemon) metaFlushLoop() {
	for {
		select {
		case <-d.ctx.Done():
			return
		case id := <-d.metaQ:
			for attempt := 0; ; attempt++ {
				err := d.flushMeta(id)
				if err == nil {
					break
				}
				if d.ctx.Err() != nil {
					return
				}
				if attempt == 3 || attempt%30 == 29 {
					log.Printf("[vold] metadata flush of %s: %v (still retrying)", id, err)
				}
				if attempt >= metaFlushMaxAttempts {
					// Past this the control plane's backstop owns the flush
					// (it holds the bodies until they are in S3); a worker
					// stuck on one commit would starve the others.
					log.Printf("[vold] metadata flush of %s: giving up after %d attempts: %v", id, attempt+1, err)
					d.dropMetaPending(id)
					break
				}
				select {
				case <-d.ctx.Done():
					return
				case <-time.After(min(time.Duration(attempt+1)*500*time.Millisecond, 30*time.Second)):
				}
			}
		}
	}
}

// flushMeta uploads one commit's metadata and reports it. A commit the
// control plane no longer knows (it never landed, or was purged) is done.
func (d *Daemon) flushMeta(commitID string) error {
	b, err := os.ReadFile(d.metaPendingPath(commitID))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var p metaPending
	if err := json.Unmarshal(b, &p); err != nil {
		log.Printf("[vold] metadata of %s unreadable (%v); dropped (the control plane flushes it)", commitID, err)
		d.dropMetaPending(commitID)
		return nil
	}
	for _, o := range p.Meta {
		if got := sum(o.Body).String(); got != o.Sha {
			log.Printf("[vold] metadata of %s: %s %s hashes to %s; dropped (the control plane flushes it)", commitID, o.Kind, o.Sha, got)
			d.dropMetaPending(commitID)
			return nil
		}
	}
	ctx, cancel := context.WithTimeout(d.lane(d.ctx, "meta"), 2*time.Minute)
	defer cancel()
	if d.cfg.Objects == nil {
		return ErrStoreDisabled
	}
	if _, stale := d.metaStale.Load(commitID); stale {
		if keep, err := d.staleMetaRecorded(ctx, p); err != nil {
			return err
		} else if !keep {
			d.dropMetaPending(commitID)
			d.metaStale.Delete(commitID)
			return nil
		}
		d.metaStale.Delete(commitID)
	}
	if err := d.uploadMeta(ctx, p.OrgID, p.VolumeID, p.CommitID, p.Meta); err != nil {
		return err
	}
	if mc, ok := d.cfg.CP.(MetaCP); ok {
		if err := mc.MetaFlushed(ctx, p.VolumeID, p.CommitID); err != nil {
			switch httpStatus(err) {
			case 404, 409, 410:
				// Unknown or ended commit: the S3 copy was all that was left.
			case 400, 401, 403:
				// Refused for good: the objects are in S3, and the control
				// plane's own flush (30 s after the commit) finds them there.
				log.Printf("[vold] metadata of %s is in S3; the report was refused (%v), the control plane's flush takes over", commitID, err)
			default:
				return fmt.Errorf("report meta-flushed: %w", err)
			}
		}
	}
	d.dropMetaPending(commitID)
	return nil
}

// staleMetaRecorded reports whether metadata an earlier process left is the
// commit's as recorded. A try saves it before it submits, so the try may
// never have landed, or a later try (of another build, after a hand-off)
// may have landed other bytes: image.json and index.bin are at the commit's
// own keys, and these must never go over the recorded ones. Flushed only
// when the commit is recorded with this image and (when it carries one) this
// index; a control plane that cannot say keeps the flush as before.
func (d *Daemon) staleMetaRecorded(ctx context.Context, p metaPending) (bool, error) {
	lc, ok := d.cfg.CP.(CommitLookupCP)
	if !ok {
		return true, nil
	}
	lctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	ref, err := lc.LookupCommit(lctx, p.VolumeID, "", p.CommitID, false)
	if err != nil {
		if cpCannotLookUp(err) {
			return true, nil
		}
		return false, fmt.Errorf("look up commit: %w", err)
	}
	if ref == nil {
		log.Printf("[vold] metadata of %s: the commit was never recorded; dropped", p.CommitID)
		return false, nil
	}
	for _, o := range p.Meta {
		if o.Kind == MetaImage && o.Sha != ref.ImageSha || o.Kind == MetaIndex && o.Sha != ref.IndexSha {
			log.Printf("[vold] metadata of %s: its %s %s is not the recorded one; dropped (the control plane flushes what it holds)", p.CommitID, o.Kind, o.Sha)
			return false, nil
		}
	}
	return true, nil
}

// ---- readers ----

// metaFallback reads a metadata object the control plane still holds for a
// commit whose flush has not landed yet, verified against its sha.
func (d *Daemon) metaFallback(ctx context.Context, kind, org, volumeID, sha string) ([]byte, error) {
	mc, ok := d.cfg.CP.(MetaCP)
	if !ok {
		return nil, ErrMetaNotFound
	}
	b, err := mc.GetMeta(ctx, kind, org, volumeID, sha)
	if err != nil {
		return nil, err
	}
	if got := sum(b).String(); got != sha {
		return nil, fmt.Errorf("control plane %s %s hashes to %s", kind, sha, got)
	}
	return b, nil
}
