package main

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A WAL-mode SQLite database needs its -wal and -shm beside it to open, and
// a reader cannot create them on a read-only mount: "unable to open database
// file". A view's disk (head's image as it mounted, or as a pull swapped it
// in) is given an empty pair beside every such database, written through the
// view's private path. An empty WAL holds no frames, so the reader sees the
// database file's own committed content. A database a view sync brings in
// later needs none: it goes in as one rollback-journal file (volViewSQLite).

// volViewWALScanned is, per mount, the generation whose disk was scanned.
var volViewWALScanned sync.Map // mountID -> int

// volViewWALMax bounds the files a scan reads a header of.
const volViewWALMax = 4096

// volViewWALDatabases lists the WAL-mode databases in a commit: regular
// files whose size fits SQLite pages and whose header says WAL.
func volViewWALDatabases(ctx context.Context, mi vold.MountInfo, ref vold.CommitRef) ([]string, error) {
	gw := volGW.Load()
	if gw == nil {
		return nil, errVolUnavailable
	}
	st := gw.BlockStore()
	idx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(ref))
	if err != nil {
		return nil, err
	}
	var cands []*volimg.Entry
	err = idx.Walk(ctx, "", func(e *volimg.Entry) bool {
		if e.Type == volimg.TypeFile && e.Size >= 512 && e.Size%512 == 0 && !volViewSidecarName(e.Path) && !volimg.IsTransient(e.Path) {
			c := *e
			cands = append(cands, &c)
		}
		return len(cands) < volViewWALMax
	})
	if err != nil || len(cands) == 0 {
		return nil, err
	}
	img, err := volimg.LoadImage(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(ref))
	if err != nil {
		return nil, err
	}
	var out []string
	var hdr bytes.Buffer
	for _, e := range cands {
		hdr.Reset()
		if err := gw.Read(ctx, mi.OrgID, img, e, 0, 20, &hdr); err != nil {
			return nil, err
		}
		if volIsWALHeader(hdr.Bytes()) {
			out = append(out, e.Path)
		}
	}
	return out, nil
}

// volIsWALHeader: "SQLite format 3\0", file format write and read versions 2.
func volIsWALHeader(h []byte) bool {
	return len(h) >= 20 && string(h[:16]) == "SQLite format 3\x00" && h[18] == 2 && h[19] == 2
}

func volViewSidecarName(p string) bool {
	return strings.HasSuffix(p, "-wal") || strings.HasSuffix(p, "-shm") || strings.HasSuffix(p, "-journal")
}

// volViewWALScript gives each database ("$@", relative to the view) an
// empty -wal and -shm where it has none.
const volViewWALScript = `cd "$1" || exit 1; shift
for f; do
  [ -f "$f" ] || continue
  [ -e "$f-wal" ] || : > "$f-wal"
  [ -e "$f-shm" ] || : > "$f-shm"
done
exit 0`

// volViewEnsureWAL gives the WAL databases of the commit a view's disk
// shows their sidecars, once per mount generation.
func volViewEnsureWAL(ctx context.Context, sandboxID string, mi vold.MountInfo, view string, shown vold.CommitRef) {
	if view == "" || shown.ImageSha == "" {
		return
	}
	if g, ok := volViewWALScanned.Load(mi.MountID); ok && g.(int) == mi.Generation {
		return
	}
	dbs, err := volViewWALDatabases(ctx, mi, shown)
	if err != nil {
		log.Printf("[host-agent] %s: view %s: find WAL databases: %v", sandboxID, mi.MountID, err)
		return
	}
	if len(dbs) > 0 {
		g := volGuestFS{sandboxID: sandboxID, root: view}
		for i := 0; i < len(dbs); i += 400 {
			args := append([]string{"sh", "-c", volViewWALScript, "sh", view}, dbs[i:min(i+400, len(dbs))]...)
			if err := g.exec(ctx, args...); err != nil {
				log.Printf("[host-agent] %s: view %s: WAL sidecars: %v", sandboxID, mi.MountID, err)
				return
			}
		}
		log.Printf("[host-agent] %s: view %s: %d WAL database(s) given their sidecars", sandboxID, mi.MountID, len(dbs))
	}
	volViewWALScanned.Store(mi.MountID, mi.Generation)
}

// volViewEnsureWALAfterMount runs volViewEnsureWAL for a mount the guest just
// mounted, when it is a view.
func volViewEnsureWALAfterMount(sandboxID, mountID string) {
	c := volClient()
	if c == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	mi, err := c.Mount(ctx, mountID, 0)
	if err != nil || !mi.ReadOnly || !mi.View || mi.Device.ReadOnly || mi.Closed {
		return
	}
	_, view, err := volGuest{}.MountView(ctx, sandboxID, volGuestMountReq(mi.MountPath, true, true, mi.Device))
	if err != nil {
		log.Printf("[host-agent] %s: view %s: %v", sandboxID, mountID, fmt.Errorf("WAL sidecars: %w", err))
		return
	}
	shown := mi.Mounted
	if shown.ImageSha == "" {
		shown = mi.BaseRef
	}
	volViewEnsureWAL(ctx, sandboxID, mi, view, shown)
}
