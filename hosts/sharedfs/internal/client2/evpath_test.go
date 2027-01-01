package client2

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// BenchmarkEventPath: a host client's cost per event of the volume's stream
// (decode a frame + apply), with the swarm's edit mix (create tmp, publish,
// rename over the final name) in 1,000 cached sandbox dirs. At 10,000
// sandboxes x 2 ops/s a host client receives every event of the volume
// (~30,000/s); ns/op here is per event.
func BenchmarkEventPath(b *testing.B) {
	c, err := New(Config{Metad: "127.0.0.1:1", Vol: "bench", Cache: b.TempDir(), ID: "bench/me"})
	if err != nil {
		b.Fatal(err)
	}
	const dirs = 1000
	for d := 0; d < dirs; d++ {
		c.dirs[uint64(1000+d)] = &dirc{ents: map[string]wire2.Dirent{}, complete: true}
	}
	mk := func(i int) []wire2.Event {
		dir := uint64(1000 + i%dirs)
		ino := uint64(1_000_000 + i)
		in := &wire2.Inode{Ino: ino, Type: "f", Mode: 0o644, Size: 4096, Ver: 2, Nlink: 1, NChunks: 1, Mtime: 1794554790123456789, Ctime: 1794554790123456789}
		tmp := fmt.Sprintf(".f%d.%d.tmp", i%8, i)
		by, ep := fmt.Sprintf("host/swarm-h%03d", i%100), "e1"
		st := func(k int) string { return fmt.Sprintf("%016x%04x", 1_000_000+i, k) }
		return []wire2.Event{
			{Stamp: st(0), Kind: wire2.EvCreate, By: by, Epoch: ep, Parent: dir, Name: tmp, Ino: ino, Inode: in, WallNs: 1, Batch: true},
			{Stamp: st(1), Kind: wire2.EvPublish, By: by, Epoch: ep, Ino: ino, Inode: in, Prev: 1, WallNs: 1, Batch: true},
			{Stamp: st(2), Kind: wire2.EvRename, By: by, Epoch: ep, Parent: dir, Name: tmp, Parent2: dir, Name2: fmt.Sprintf("f%d", i%8), Ino: ino, Ino2: ino - 8, Inode: in, WallNs: 1, Batch: true},
		}
	}
	// frames of 30 events (10 edits), as the tailer groups them under load
	const perFrame = 10
	nFrames := b.N/(3*perFrame) + 1
	frames := make([][]byte, nFrames)
	for f := range frames {
		var es []wire2.Event
		for k := 0; k < perFrame; k++ {
			es = append(es, mk(f*perFrame+k)...)
		}
		js, _ := json.Marshal(wire2.Events{Events: es, Head: es[len(es)-1].Stamp})
		frames[f] = js
	}
	b.ResetTimer()
	t0 := time.Now()
	for f := range frames {
		c.decodeFrame(rawFrame{typ: wire2.FEvents, js: frames[f], recv: time.Now().UnixNano()})
		c.emu.Lock()
		q := c.evq
		c.evq, c.evqT = nil, nil
		c.emu.Unlock()
		for _, es := range q {
			for i := range es.Events {
				c.applyEvent(&es.Events[i])
				c.setApplied(es.Events[i].Stamp)
			}
		}
	}
	el := time.Since(t0)
	b.ReportMetric(float64(nFrames*3*perFrame)/el.Seconds(), "events/s")
	_ = wire.MaxFrame
}
