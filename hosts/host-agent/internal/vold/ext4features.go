package vold

import (
	"context"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Ext4CP takes a mount's report of the ext4 features its image carries that
// the host does not handle (volimg.Ext4Unsupported): the volume's health says
// what each one costs and what to do. A CPClient that lacks it is told
// nothing.
type Ext4CP interface {
	Ext4Features(ctx context.Context, mountID string, features []string) error
}

// ext4ReportTimeout bounds one report; a failed one is sent again by the
// next commit.
const ext4ReportTimeout = 15 * time.Second

// noteExt4Features reads the superblock of the image a commit of e saves and
// has the set of volimg.Ext4Unsupported features it carries reported to the
// control plane whenever it differs from the last set the control plane took,
// the first one after the mount opened included (none, too: the volume's
// health then stops naming what an earlier mount reported). A guest turns one
// on or off only with tune2fs or mke2fs, which writes the superblock: once a
// commit has read it, block 0 untouched by e is not read again. It never
// fails or holds up the commit: the image is saved block for block whatever
// it carries.
func (m *Mount) noteExt4Features(e *epoch, img ImageView, mountID string) {
	cp, ok := m.d.cfg.CP.(Ext4CP)
	if !ok {
		return
	}
	if m.ext4Want.Load() == nil || e.bm.blockTouched(0) {
		ctx, cancel := context.WithTimeout(m.d.ctx, 10*time.Second)
		sb := make([]byte, 1024)
		err := img.ReadAt(ctx, sb, 1024)
		cancel()
		if err != nil {
			return
		}
		key := strings.Join(volimg.Ext4Unsupported(sb), ",")
		m.ext4Want.Store(&key)
	}
	if m.ext4Owed() {
		go m.flushExt4(cp, mountID)
	}
}

// ext4Owed reports whether the control plane has not taken the set the
// image carries now.
func (m *Mount) ext4Owed() bool {
	want, sent := m.ext4Want.Load(), m.ext4Sent.Load()
	return want != nil && (sent == nil || *sent != *want)
}

// flushExt4 reports the image's set until the control plane has the latest.
// One runs at a time; a set that changes while one reports is sent once it
// is done (the loop looks again after it lets go). A failed report waits for
// the next commit.
func (m *Mount) flushExt4(cp Ext4CP, mountID string) {
	for m.ext4Owed() && m.ext4Mu.TryLock() {
		failed := false
		for m.ext4Owed() {
			key := *m.ext4Want.Load()
			if !m.sendExt4(cp, mountID, key) {
				failed = true
				break
			}
		}
		m.ext4Mu.Unlock()
		if failed {
			return
		}
	}
}

// sendExt4 sends one set. A control plane without the route (404, an older
// one) has nothing to keep: the set counts as taken.
func (m *Mount) sendExt4(cp Ext4CP, mountID, key string) bool {
	var on []string
	if key != "" {
		on = strings.Split(key, ",")
	}
	ctx, cancel := context.WithTimeout(m.d.ctx, ext4ReportTimeout)
	defer cancel()
	if err := cp.Ext4Features(ctx, mountID, on); err != nil && httpStatus(err) != http.StatusNotFound {
		log.Printf("[vold] %s: report of the image's ext4 features [%s]: %v", m.key(), key, err)
		return false
	}
	m.ext4Sent.Store(&key)
	if key != "" {
		log.Printf("[vold] %s: the image carries ext4 %s, which the host does not handle; the volume's health names it", m.key(), key)
	}
	return true
}
