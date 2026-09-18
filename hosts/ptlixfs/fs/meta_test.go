package fs

import (
	"bytes"
	"context"
	"encoding/json"
	"reflect"
	"sort"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/ptlixfs/client"
	"github.com/kortix-ai/platinum/hosts/ptlixfs/testsupport/fakelixvold"
)

func TestMetaCodecRoundTrip(t *testing.T) {
	m := NewMeta()
	m.Entries["/a.txt"] = MetaEntry{
		Mode: syscall.S_IFREG | 0o640, UID: 1000, GID: 1000,
		MtimeNs: 1700000000123456789, CtimeNs: 1700000000123456789,
		Xattrs: map[string][]byte{"user.tag": []byte("hello"), "user.bin": {0x00, 0xff, 0x7f}},
		Ino:    firstDynamicIno + 1,
	}
	m.Entries["/link"] = MetaEntry{Mode: syscall.S_IFLNK | 0o777, Symlink: "../a.txt"}
	m.Entries["/h1"] = MetaEntry{Mode: syscall.S_IFREG | 0o644, LinkGroup: "g7", Ino: 7}
	m.Entries["/h2"] = MetaEntry{Mode: syscall.S_IFREG | 0o644, LinkGroup: "g7", Ino: 7}
	m.Groups["g7"] = LinkGroup{Ino: 7, Members: []string{"/h2", "/h1"}}
	m.NextIno = firstDynamicIno + 9

	b, err := EncodeMeta(m)
	if err != nil {
		t.Fatalf("EncodeMeta: %v", err)
	}
	got, err := DecodeMeta(b)
	if err != nil {
		t.Fatalf("DecodeMeta: %v", err)
	}

	if got.Entries["/a.txt"].Mode != syscall.S_IFREG|0o640 {
		t.Errorf("mode lost: %o", got.Entries["/a.txt"].Mode)
	}
	if !bytes.Equal(got.Entries["/a.txt"].Xattrs["user.bin"], []byte{0x00, 0xff, 0x7f}) {
		t.Errorf("binary xattr did not survive the JSON round trip: %v",
			got.Entries["/a.txt"].Xattrs["user.bin"])
	}
	if got.Entries["/link"].Symlink != "../a.txt" {
		t.Errorf("symlink target lost: %q", got.Entries["/link"].Symlink)
	}
	if got.NextIno != firstDynamicIno+9 {
		t.Errorf("NextIno lost: %d", got.NextIno)
	}
	if !reflect.DeepEqual(got.Groups["g7"].Members, []string{"/h1", "/h2"}) {
		t.Errorf("group members not sorted on encode: %v", got.Groups["g7"].Members)
	}

	// Deterministic: re-encoding an unchanged sidecar must be byte identical,
	// so a no-op does not create a Lix commit.
	b2, err := EncodeMeta(got)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b, b2) {
		t.Errorf("encode is not deterministic:\n%s\n---\n%s", b, b2)
	}
}

func TestMetaCodecEmptyAndVersion(t *testing.T) {
	m, err := DecodeMeta(nil)
	if err != nil || m == nil || len(m.Entries) != 0 {
		t.Fatalf("an absent sidecar must decode to an empty one, got %v %v", m, err)
	}
	if _, err := DecodeMeta([]byte("{")); err == nil {
		t.Error("malformed JSON must be an error, not an empty sidecar")
	}
	future, _ := json.Marshal(map[string]any{"version": MetaVersion + 1})
	if _, err := DecodeMeta(future); err == nil {
		t.Error("a sidecar from a newer ptlixfs must be refused, not silently truncated")
	}
}

func TestMetaCodecDropsZeroEntries(t *testing.T) {
	m := NewMeta()
	m.Entries["/nothing"] = MetaEntry{}
	b, err := EncodeMeta(m)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(b, []byte("/nothing")) {
		t.Errorf("an all-default entry must not be stored:\n%s", b)
	}
}

func TestHashInoStaysBelowDynamicRange(t *testing.T) {
	seen := map[uint64]string{}
	for _, p := range []string{"/", "/a", "/a/b", "/x/y/z", "/etc/passwd"} {
		ino := HashIno(p)
		if ino < 2 || ino >= firstDynamicIno {
			t.Errorf("HashIno(%q) = %d out of range", p, ino)
		}
		if prev, ok := seen[ino]; ok {
			t.Errorf("collision: %q and %q both hash to %d", prev, p, ino)
		}
		seen[ino] = p
	}
	if HashIno("/a") != HashIno("/a") {
		t.Error("HashIno must be stable across calls (it survives a remount)")
	}
}

// --- store ---------------------------------------------------------------

func newTestStore(t *testing.T) (*MetaStore, *fakelixvold.Server) {
	t.Helper()
	srv := fakelixvold.New("tok", "org_test", "vol_test")
	t.Cleanup(srv.Close)
	cl, err := client.New(client.Config{
		BaseURL: srv.URL(), Token: "tok", OrgID: "org_test", VolumeID: "vol_test",
	})
	if err != nil {
		t.Fatal(err)
	}
	s := NewMetaStore(cl, time.Millisecond, 10*time.Millisecond, nil)
	if err := s.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	return s, srv
}

func TestStoreUpdateAndFlush(t *testing.T) {
	s, srv := newTestStore(t)
	s.Update("/a", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o600; e.UID = 42 })

	if _, ok := srv.Content(MetaPath); ok {
		t.Fatal("the sidecar must not be written before a flush (writes are debounced)")
	}
	if err := s.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	b, ok := srv.Content(MetaPath)
	if !ok {
		t.Fatal("sidecar was not written")
	}
	m, err := DecodeMeta(b)
	if err != nil {
		t.Fatal(err)
	}
	if m.Entries["/a"].UID != 42 {
		t.Errorf("uid not persisted: %+v", m.Entries["/a"])
	}

	// A second flush with nothing dirty must not rewrite (no pointless commit).
	before, _ := srv.Content(MetaPath)
	if err := s.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	after, _ := srv.Content(MetaPath)
	if !bytes.Equal(before, after) {
		t.Error("a clean flush rewrote the sidecar")
	}
}

func TestStoreDebouncedFlush(t *testing.T) {
	s, srv := newTestStore(t)
	s.Start()
	t.Cleanup(func() { _ = s.Close(context.Background()) })

	for i := 0; i < 20; i++ {
		s.Update("/a", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o600; e.UID = uint32(i) })
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if b, ok := srv.Content(MetaPath); ok {
			m, err := DecodeMeta(b)
			if err != nil {
				t.Fatal(err)
			}
			if m.Entries["/a"].UID == 19 {
				return
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("the debounced flusher never wrote the final value back")
}

func TestStoreRenameKeepsInoAndGroup(t *testing.T) {
	s, _ := newTestStore(t)
	ino := s.AllocIno("/a")
	s.Update("/a", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o600 })
	s.Rename("/a", "/b")

	if _, ok := s.Get("/a"); ok {
		t.Error("the old path must be gone after a rename")
	}
	if got := s.Ino("/b"); got != ino {
		t.Errorf("rename changed the inode number: %d -> %d", ino, got)
	}
}

func TestStoreRenameMovesSubtree(t *testing.T) {
	s, _ := newTestStore(t)
	s.Update("/d", func(e *MetaEntry) { e.Mode = syscall.S_IFDIR | 0o755 })
	s.Update("/d/x", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o600 })
	s.Update("/d/sub/y", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o604 })
	s.Update("/dd/keep", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o644 })

	s.Rename("/d", "/e")

	if _, ok := s.Get("/d/x"); ok {
		t.Error("/d/x should have moved")
	}
	if e, ok := s.Get("/e/x"); !ok || e.Mode != syscall.S_IFREG|0o600 {
		t.Errorf("/e/x missing or wrong: %+v %v", e, ok)
	}
	if e, ok := s.Get("/e/sub/y"); !ok || e.Mode != syscall.S_IFREG|0o604 {
		t.Errorf("/e/sub/y missing or wrong: %+v %v", e, ok)
	}
	if _, ok := s.Get("/dd/keep"); !ok {
		t.Error("/dd is not under /d and must not have been touched")
	}
}

func TestStoreLinkGroup(t *testing.T) {
	s, _ := newTestStore(t)
	s.Update("/h1", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o644 })

	ino, members := s.AddLink("/h1", "/h2")
	sort.Strings(members)
	if !reflect.DeepEqual(members, []string{"/h1", "/h2"}) {
		t.Fatalf("members = %v", members)
	}
	if s.Ino("/h1") != ino || s.Ino("/h2") != ino {
		t.Errorf("both names must report the same inode: %d %d %d", s.Ino("/h1"), s.Ino("/h2"), ino)
	}
	if s.Nlink("/h1") != 2 || s.Nlink("/h2") != 2 {
		t.Errorf("nlink = %d/%d, want 2/2", s.Nlink("/h1"), s.Nlink("/h2"))
	}
	if got := s.LinkMembers("/h1"); len(got) != 2 {
		t.Errorf("LinkMembers = %v, want both names (the flush fan-out depends on it)", got)
	}

	_, ino3 := s.AddLink("/h1", "/h3")
	if len(ino3) != 3 || s.Nlink("/h3") != 3 {
		t.Errorf("third link: members=%v nlink=%d", ino3, s.Nlink("/h3"))
	}

	// Unlinking one name drops it from the group.
	s.Remove("/h2")
	if s.Nlink("/h1") != 2 {
		t.Errorf("nlink after unlink = %d, want 2", s.Nlink("/h1"))
	}
	// Down to one name: the group collapses but the survivor keeps the inode.
	s.Remove("/h3")
	if s.Nlink("/h1") != 1 {
		t.Errorf("nlink after second unlink = %d, want 1", s.Nlink("/h1"))
	}
	if s.Ino("/h1") != ino {
		t.Errorf("the survivor's inode number changed: %d -> %d", ino, s.Ino("/h1"))
	}
	if got := s.LinkMembers("/h1"); len(got) != 1 || got[0] != "/h1" {
		t.Errorf("LinkMembers after collapse = %v", got)
	}
}

func TestStoreXattrs(t *testing.T) {
	s, _ := newTestStore(t)
	const xattrCreate, xattrReplace = 1, 2

	if errno := s.SetXattr("/f", "user.a", []byte("1"), xattrReplace); errno != syscall.ENODATA {
		t.Errorf("XATTR_REPLACE on a missing attr = %v, want ENODATA", errno)
	}
	if errno := s.SetXattr("/f", "user.a", []byte("1"), 0); errno != 0 {
		t.Fatalf("set: %v", errno)
	}
	if errno := s.SetXattr("/f", "user.a", []byte("2"), xattrCreate); errno != syscall.EEXIST {
		t.Errorf("XATTR_CREATE on an existing attr = %v, want EEXIST", errno)
	}
	if v, ok := s.GetXattr("/f", "user.a"); !ok || string(v) != "1" {
		t.Errorf("get = %q %v", v, ok)
	}
	_ = s.SetXattr("/f", "user.b", []byte{0, 1, 2}, 0)
	if got := s.ListXattr("/f"); !reflect.DeepEqual(got, []string{"user.a", "user.b"}) {
		t.Errorf("list = %v", got)
	}
	if errno := s.RemoveXattr("/f", "user.a"); errno != 0 {
		t.Fatal(errno)
	}
	if errno := s.RemoveXattr("/f", "user.a"); errno != syscall.ENODATA {
		t.Errorf("double remove = %v, want ENODATA", errno)
	}
	if _, ok := s.GetXattr("/f", "user.a"); ok {
		t.Error("attr still present after remove")
	}
}

func TestStoreChildren(t *testing.T) {
	s, _ := newTestStore(t)
	s.Update("/a", func(e *MetaEntry) { e.Mode = syscall.S_IFDIR | 0o755 })
	s.Update("/a/b", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o644 })
	s.Update("/a/c", func(e *MetaEntry) { e.Mode = syscall.S_IFDIR | 0o755 })
	s.Update("/a/c/d", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o644 })
	s.Update("/top", func(e *MetaEntry) { e.Mode = syscall.S_IFREG | 0o644 })

	kids := s.Children("/a")
	if len(kids) != 2 || kids["b"].Mode == 0 || kids["c"].Mode == 0 {
		t.Errorf("Children(/a) = %v", keysOf(kids))
	}
	root := s.Children("/")
	if _, ok := root["a"]; !ok {
		t.Errorf("Children(/) = %v, want a and top", keysOf(root))
	}
	if _, ok := root["top"]; !ok {
		t.Errorf("Children(/) = %v, want a and top", keysOf(root))
	}
	if _, ok := root["b"]; ok {
		t.Errorf("Children(/) leaked a grandchild: %v", keysOf(root))
	}
}

func keysOf(m map[string]MetaEntry) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func TestStoreRemovePrefix(t *testing.T) {
	s, _ := newTestStore(t)
	s.Update("/d/x", func(e *MetaEntry) { e.Mode = 1 })
	s.Update("/d/y/z", func(e *MetaEntry) { e.Mode = 1 })
	s.Update("/dd/keep", func(e *MetaEntry) { e.Mode = 1 })
	s.RemovePrefix("/d")
	if _, ok := s.Get("/d/x"); ok {
		t.Error("/d/x survived")
	}
	if _, ok := s.Get("/d/y/z"); ok {
		t.Error("/d/y/z survived")
	}
	if _, ok := s.Get("/dd/keep"); !ok {
		t.Error("/dd/keep was wrongly removed")
	}
}
