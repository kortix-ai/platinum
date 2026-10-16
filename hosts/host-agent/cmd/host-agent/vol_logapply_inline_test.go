package main

import (
	"bytes"
	"context"
	"encoding/json"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

type memImage []byte

func (m memImage) ReadAt(_ context.Context, p []byte, off int64) error {
	copy(p, m[off:])
	return nil
}
func (m memImage) Size() int64 { return int64(len(m)) }

// A small file the writer logs carries its bytes and metadata from the frozen
// image, and the receiver stages it from the entry alone, without the
// writer's commit (which may not be recorded yet). A database, a big file
// and an extent outside the image go without data.
func TestVolLogInlineWriterToReceiver(t *testing.T) {
	ctx := context.Background()
	img := make(memImage, 64<<10)
	copy(img[4096:], "hello")
	copy(img[8192:], "tail")
	copy(img[12288:], "SQLite format 3\x00 and more than enough bytes")
	vid := volimg.VidOf("vc_01J9Z3K8Q4W5E6R7T8Y9V0A1B2")
	vs := volimg.VidString(vid)
	file := func(p string, size uint64, ext ...volimg.Extent) *volimg.Entry {
		return &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100640, UID: 1000, GID: 1001, MtimeNs: 1_700_000_000_123_456_789,
			Size: size, Nlink: 1, Vid: vid, Extents: ext}
	}
	ops := []volimg.EntryOp{
		{Entry: file("a.txt", 5, volimg.Extent{ImageOff: 4096, Len: 4096})},
		{Entry: file("sparse", 4100, volimg.Extent{FileOff: 4096, ImageOff: 8192, Len: 4096})},
		{Entry: file("notes.bin", 44, volimg.Extent{ImageOff: 12288, Len: 4096})},
		{Entry: file("big", vold.LogInlineMax+1, volimg.Extent{ImageOff: 0, Len: 4096})},
		{Entry: file("evil", 5, volimg.Extent{ImageOff: 1 << 40, Len: 4096})},
		{Entry: &volimg.Entry{Path: "d", Type: volimg.TypeDir, Mode: 0o40700, UID: 7, GID: 8, MtimeNs: 42, Nlink: 2, Vid: vid}},
	}
	var changes []vold.LogChange
	for _, op := range ops {
		c := vold.LogChange{Path: op.Entry.Path, Op: "put", Vid: vs, Size: int64(op.Entry.Size)}
		if op.Entry.Type == volimg.TypeDir {
			c.Op, c.Size = "mkdir", 0
		}
		changes = append(changes, c)
	}
	volLogInline(ctx, img, ops, changes)
	inline := map[string]vold.LogChange{}
	for _, c := range changes {
		if c.Inline {
			inline[c.Path] = c
		}
	}
	if len(inline) != 3 {
		t.Fatalf("inline entries = %v, want a.txt, sparse and d", inline)
	}
	if a := inline["a.txt"]; string(a.Data) != "hello" || a.Holes || a.Mode != 0o100640 || a.UID != 1000 || a.MtimeNs != 1_700_000_000_123_456_789 {
		t.Errorf("a.txt = %+v", a)
	}
	if s := inline["sparse"]; !s.Holes || !bytes.Equal(s.Data, append(make([]byte, 4096), "tail"...)) {
		t.Errorf("sparse = holes %v, %d bytes", s.Holes, len(s.Data))
	}
	if d := inline["d"]; d.Mode != 0o40700 || d.UID != 7 || d.Data != nil || !d.SelfContained() {
		t.Errorf("d = %+v", d)
	}

	// Through the control plane (the same JSON fields) to a receiver.
	raw, err := json.Marshal(changes)
	if err != nil {
		t.Fatal(err)
	}
	var entries []volLogEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		t.Fatal(err)
	}
	var puts []*volLogEff
	for i, e := range entries {
		e.Seq = int64(i + 1)
		if e.Inline && e.Op == "put" {
			puts = append(puts, &volLogEff{volLogEntry: e, bases: map[string]bool{"": true}, last: e.Seq})
		}
	}
	// One the writer would not have sent: a database's bytes are refused here too.
	db := volLogEntry{Seq: 99, Path: "x.bin", Op: "put", Vid: vs, Size: 120, Inline: true, Data: append([]byte("SQLite format 3\x00"), make([]byte, 104)...)}
	puts = append(puts, &volLogEff{volLogEntry: db, bases: map[string]bool{"": true}, last: 99})
	// gw is nil: loading any writer's commit would panic.
	a := &volLogApplier{n: map[string]int{}, srcs: map[string]*volLogSrc{}}
	got := a.prepare(ctx, puts)
	if len(got) != 2 || len(a.srcs) != 0 || a.n["skipped"] != 1 {
		t.Fatalf("prepared %d (srcs %d, skipped %d), want a.txt and sparse from their entries alone", len(got), len(a.srcs), a.n["skipped"])
	}
	for _, p := range got {
		we := p.we
		if we.Type != volimg.TypeFile || we.Vid != vid || we.Mode != 0o100640 || we.UID != 1000 || we.GID != 1001 ||
			we.MtimeNs != 1_700_000_000_123_456_789 || int64(we.Size) != p.eff.Size || !bytes.Equal(p.body, p.eff.Data) {
			t.Errorf("%s: entry %+v body %d bytes", p.eff.Path, we, len(p.body))
		}
		var alloc uint64
		for _, x := range we.Extents {
			alloc += x.Len
		}
		if sparse := alloc < we.Size; sparse != (p.eff.Path == "sparse") {
			t.Errorf("%s: staged sparse=%v", p.eff.Path, sparse)
		}
	}
}
