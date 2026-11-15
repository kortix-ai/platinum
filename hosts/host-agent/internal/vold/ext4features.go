package vold

import (
	"context"
	"log"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Ext4CP takes a mount's report of the ext4 features its image carries that
// the host does not read (volimg.Ext4Unsupported): the volume's health says
// what each one costs and what to do. A CPClient that lacks it is told
// nothing.
type Ext4CP interface {
	Ext4Features(ctx context.Context, mountID string, features []string) error
}

// ext4ReportTimeout bounds one report; a failed one is sent again by the
// next commit that reads the superblock.
const ext4ReportTimeout = 15 * time.Second

// noteExt4Features reads the superblock of the image a commit of e saves and,
// when the features of volimg.Ext4Unsupported it carries differ from what the
// control plane was last told, tells it, in the background. A guest turns one
// on only with tune2fs or mke2fs, which writes the superblock: once a commit
// has read it, block 0 untouched by e is not read again. It never fails or
// holds up the commit: the image is saved block for block whatever it
// carries, and only the journal replay refuses fast_commit (volimg).
func (m *Mount) noteExt4Features(e *epoch, img ImageView, mountID string) {
	cp, ok := m.d.cfg.CP.(Ext4CP)
	if !ok {
		return
	}
	last := m.ext4Seen.Load()
	if last != nil && !e.bm.blockTouched(0) {
		return
	}
	ctx, cancel := context.WithTimeout(m.d.ctx, 10*time.Second)
	sb := make([]byte, 1024)
	err := img.ReadAt(ctx, sb, 1024)
	cancel()
	if err != nil {
		return
	}
	on := volimg.Ext4Unsupported(sb)
	key := strings.Join(on, ",")
	if (last == nil && key == "") || (last != nil && *last == key) {
		m.ext4Seen.Store(&key)
		return
	}
	if !m.ext4Mu.TryLock() {
		return
	}
	go func() {
		defer m.ext4Mu.Unlock()
		ctx, cancel := context.WithTimeout(m.d.ctx, ext4ReportTimeout)
		defer cancel()
		if err := cp.Ext4Features(ctx, mountID, on); err != nil {
			log.Printf("[vold] %s: report of the image's ext4 features [%s]: %v", m.key(), key, err)
			return
		}
		m.ext4Seen.Store(&key)
		if key != "" {
			log.Printf("[vold] %s: the image carries ext4 %s, which the host does not read; the volume's health names it", m.key(), key)
		}
	}()
}
