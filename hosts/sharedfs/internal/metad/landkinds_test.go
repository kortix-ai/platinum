package metad

import (
	"crypto/sha256"
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Every kind of change made in a fork must reach the parent through land,
// entry by entry: the parent equals the fork afterwards.

type lkEntry struct {
	typ, hash, target, xattrs string
	mode, uid, gid, nlink     uint32
	mtime                     int64
}

// lkTree reads the whole tree of c: path -> attributes, content hash, xattrs.
func lkTree(t *testing.T, e *tenv, c *tc, dir uint64, prefix string, out map[string]lkEntry) {
	t.Helper()
	var ds []wire2.Dirent
	cur := ""
	for {
		r := c.ok(wire2.Req{Op: wire2.OReaddir, Ino: dir, Cursor: cur, Limit: 100})
		ds = append(ds, r.Dirents...)
		if r.Cursor == "" {
			break
		}
		cur = r.Cursor
	}
	sort.Slice(ds, func(i, j int) bool { return ds[i].Name < ds[j].Name })
	for _, d := range ds {
		in := c.look(dir, d.Name)
		if in == nil {
			t.Fatalf("%s%s: listed but not found", prefix, d.Name)
		}
		en := lkEntry{typ: in.Type, target: in.Target, mode: in.Mode, uid: in.Uid, gid: in.Gid, nlink: in.Nlink, mtime: in.Mtime}
		if in.Type == "f" {
			h := sha256.New()
			if in.NChunks > 0 && len(in.Inline) == 0 {
				for _, ck := range c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: in.Ino}).Chunks {
					h.Write([]byte(ck))
				}
			} else {
				h.Write(in.Inline)
			}
			en.hash = fmt.Sprintf("%d:%x", in.Size, h.Sum(nil)[:8])
		}
		var xs []string
		for _, x := range c.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: in.Ino}).Xattrs {
			xs = append(xs, x.Name+"="+string(x.Value))
		}
		en.xattrs = strings.Join(xs, ",")
		out[prefix+d.Name] = en
		if in.Type == "d" {
			lkTree(t, e, c, in.Ino, prefix+d.Name+"/", out)
		}
	}
}

func TestLandEveryKindOfChange(t *testing.T) {
	big := []byte(strings.Repeat("B", 3000)) // chunked: > InlineMax is not needed, one chunk by hash
	big2 := []byte(strings.Repeat("C", 5000))
	type fx struct {
		e    *tenv
		k    *tc
		ino  map[string]uint64
		dirs map[string]uint64
	}
	pubChunk := func(f *fx, ino uint64, data []byte) {
		putChunk(t, f.e.http, data)
		f.k.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: int64(len(data)), Chunks: []string{shaHex(data)}})
	}
	cases := []struct {
		name string
		do   func(f *fx)
	}{
		{"inline content", func(f *fx) { pub(f.k, f.ino["small"], "new inline") }},
		{"chunked content", func(f *fx) { pubChunk(f, f.ino["big"], big2) }},
		{"new chunked file", func(f *fx) {
			ino := f.k.ok(create(root, "newbig")).Inode.Ino
			pubChunk(f, ino, big)
		}},
		{"truncate", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OSetattr, Ino: f.ino["small"], Set: wire2.SetSize, Size: 3})
		}},
		{"truncate chunked", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OSetattr, Ino: f.ino["big"], Set: wire2.SetSize, Size: 100})
		}},
		{"chmod only", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OSetattr, Ino: f.ino["small"], Set: wire2.SetMode, Mode: 0o600})
		}},
		{"chown only", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OSetattr, Ino: f.ino["small"], Set: wire2.SetUid | wire2.SetGid, Uid: 1234, Gid: 4321})
		}},
		{"mtime only", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OSetattr, Ino: f.ino["small"], Set: wire2.SetMtime, Mtime: 1_600_000_000_123_456_789})
		}},
		{"symlink create", func(f *fx) { f.k.ok(wire2.Req{Op: wire2.OSymlink, Parent: root, Name: "sl2", Target: "small"}) }},
		{"symlink retarget", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "sl"})
			f.k.ok(wire2.Req{Op: wire2.OSymlink, Parent: root, Name: "sl", Target: "elsewhere"})
		}},
		{"hard link created", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OLink, Ino: f.ino["small"], Parent: f.dirs["d"], Name: "hl"})
		}},
		{"hard link removed", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "hl0"})
		}},
		{"rename", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "small", Parent2: f.dirs["d"], Name2: "moved"})
		}},
		{"rename over", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "small", Parent2: root, Name2: "big"})
		}},
		{"rename of a directory", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "d", Parent2: f.dirs["e"], Name2: "d-moved"})
		}},
		{"delete", func(f *fx) { f.k.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "big"}) }},
		{"delete tree", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OUnlink, Parent: f.dirs["d"], Name: "inner"})
			f.k.ok(wire2.Req{Op: wire2.ORmdir, Parent: root, Name: "d"})
		}},
		{"mkdir", func(f *fx) { f.k.ok(mkdir(f.dirs["d"], "newdir")) }},
		{"directory attributes", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OSetattr, Ino: f.dirs["d"], Set: wire2.SetMode | wire2.SetUid, Mode: 0o700, Uid: 55})
		}},
		{"directory mtime", func(f *fx) {
			f.k.ok(wire2.Req{Op: wire2.OSetattr, Ino: f.dirs["d"], Set: wire2.SetMtime, Mtime: 1_500_000_000_000_000_001})
		}},
		{"xattr set", func(f *fx) { xset(f.k, f.ino["small"], "user.new", "v") }},
		{"xattr replace", func(f *fx) { xset(f.k, f.ino["xf"], "user.a", "replaced") }},
		{"xattr remove", func(f *fx) { xrm(f.k, f.ino["xf"], "user.b") }},
		{"xattr on a dir", func(f *fx) { xset(f.k, f.dirs["d"], "user.dir", "1") }},
		{"xattr on a new file", func(f *fx) {
			ino := f.k.ok(create(root, "nx")).Inode.Ino
			xset(f.k, ino, "user.fresh", "1")
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, nil)
			p := e.dial("lk", "P", false, "")
			f := &fx{e: e, ino: map[string]uint64{}, dirs: map[string]uint64{}}
			f.dirs["d"] = p.ok(mkdir(root, "d")).Inode.Ino
			f.dirs["e"] = p.ok(mkdir(root, "e")).Inode.Ino
			f.ino["inner"] = p.ok(create(f.dirs["d"], "inner")).Inode.Ino
			f.ino["small"] = p.ok(create(root, "small")).Inode.Ino
			pub(p, f.ino["small"], "hello small file")
			f.ino["big"] = p.ok(create(root, "big")).Inode.Ino
			putChunk(t, e.http, big)
			p.ok(wire2.Req{Op: wire2.OPublish, Ino: f.ino["big"], Size: int64(len(big)), Chunks: []string{shaHex(big)}})
			f.ino["hl0"] = p.ok(create(root, "hl0")).Inode.Ino
			p.ok(wire2.Req{Op: wire2.OLink, Ino: f.ino["hl0"], Parent: root, Name: "hl1"})
			p.ok(wire2.Req{Op: wire2.OSymlink, Parent: root, Name: "sl", Target: "small"})
			f.ino["xf"] = p.ok(create(root, "xf")).Inode.Ino
			xset(p, f.ino["xf"], "user.a", "1")
			xset(p, f.ino["xf"], "user.b", "2")
			p.fork("lkk", "")
			f.k = e.dial("lkk", "K", false, "")
			tc.do(f)
			ck := p.landOp("lkk", wire2.LandCheck, "")
			if ck.Errno != 0 || len(ck.Conflicts) != 0 {
				t.Fatalf("check: %d %s %+v", ck.Errno, ck.Detail, ck.Conflicts)
			}
			if ap := p.landOp("lkk", wire2.LandApply, ""); ap.Errno != 0 {
				t.Fatalf("apply: %d %s", ap.Errno, ap.Detail)
			}
			want, got := map[string]lkEntry{}, map[string]lkEntry{}
			lkTree(t, e, f.k, root, "", want)
			lkTree(t, e, p, root, "", got)
			var bad []string
			for n, w := range want {
				if g, ok := got[n]; !ok {
					bad = append(bad, "missing in parent: "+n)
				} else if g != w {
					bad = append(bad, fmt.Sprintf("%s: parent %+v, fork %+v", n, g, w))
				}
			}
			for n := range got {
				if _, ok := want[n]; !ok {
					bad = append(bad, "extra in parent: "+n)
				}
			}
			sort.Strings(bad)
			if len(bad) > 0 {
				t.Fatalf("parent differs from the fork after land:\n%s", strings.Join(bad, "\n"))
			}
		})
	}
}
