package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"sync/atomic"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A directory the guest removed since its commit stays removed when head
// changed only the directory's own entry (a merge moves a directory's times),
// unless the sync writes something inside it.
func TestVolGoneDirs(t *testing.T) {
	dir := func(vid string) *volimg.Entry {
		e := &volimg.Entry{Type: volimg.TypeDir}
		copy(e.Vid[:], vid)
		return e
	}
	file := func(vid string) *volimg.Entry {
		e := &volimg.Entry{Type: volimg.TypeFile}
		copy(e.Vid[:], vid)
		return e
	}
	writes := []volimg.Change{
		{Path: "a", B: dir("1"), M: dir("2")},        // removed here, head moved its times: stays gone
		{Path: "a/b", B: dir("1"), M: dir("2")},      // the same, one level down
		{Path: "k", B: dir("1"), M: dir("2")},        // removed here, but head has a new file in it
		{Path: "k/new.txt", M: file("3")},            // another mount's new file
		{Path: "here", B: dir("1"), M: dir("2")},     // still here: its entry is applied
		{Path: "fresh", M: dir("2")},                 // new in head: made
		{Path: "x", B: file("1"), M: dir("2")},       // a file that became a directory: made
		{Path: "w/rw2/d0", B: dir("1"), M: dir("2")}, // a writer's own rm -rf of a tree
		{Path: "w/rw2/d0/d1", B: dir("1"), M: dir("2")},
	}
	locals := map[string]volLocal{"here": {exists: true, isDir: true}, "w": {exists: true, isDir: true}, "w/rw2": {exists: true, isDir: true}}
	got := volGoneDirs(writes, locals)
	want := map[string]bool{"a": true, "a/b": true, "w/rw2/d0": true, "w/rw2/d0/d1": true}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("gone = %v, want %v", got, want)
	}
}

// A symlink the sync copied in takes head's vid at the next commit, like a
// file, while it is still the link the sync made.
func TestVolAdoptOpsTakesSymlinks(t *testing.T) {
	link := func() *volimg.Entry {
		return &volimg.Entry{Path: "ln", Type: volimg.TypeSymlink, Target: "a/b", Size: 3, MtimeNs: 5_000_000, Ino: 12}
	}
	head := "01J0000000000000000000000A"
	for _, c := range []struct {
		name  string
		entry *volimg.Entry
		adopt bool
	}{
		{"as the sync left it", link(), true},
		{"replaced since (another inode)", func() *volimg.Entry { e := link(); e.Ino = 13; return e }(), false},
		{"repointed since (another size)", func() *volimg.Entry { e := link(); e.Size = 4; e.Target = "a/bc"; return e }(), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			ops := []volimg.EntryOp{{Path: "ln", Entry: c.entry}}
			settled := volAdoptOps(ops, []vold.AdoptEntry{{Path: "ln", Vid: head, Size: 3, MtimeMs: 5, Ino: 12}}, nil)
			if !reflect.DeepEqual(settled, []string{"ln"}) {
				t.Fatalf("settled = %v", settled)
			}
			if got := volimg.VidString(c.entry.Vid) == head; got != c.adopt {
				t.Fatalf("adopted = %v, want %v", got, c.adopt)
			}
		})
	}
}

// A directory the sync made takes head's vid at the next commit while it is
// the same inode, whatever the files written into it did to its times.
func TestVolAdoptOpsTakesDirectoriesByInode(t *testing.T) {
	head := "01J0000000000000000000000A"
	for _, c := range []struct {
		name  string
		ino   uint64
		adopt bool
	}{{"the directory the sync made", 7, true}, {"removed and made again since", 8, false}} {
		t.Run(c.name, func(t *testing.T) {
			e := &volimg.Entry{Path: "d", Type: volimg.TypeDir, MtimeNs: 99_000_000, Ino: c.ino}
			volAdoptOps([]volimg.EntryOp{{Path: "d", Entry: e}}, []vold.AdoptEntry{{Path: "d", Vid: head, Ino: 7, Dir: true}}, nil)
			if got := volimg.VidString(e.Vid) == head; got != c.adopt {
				t.Fatalf("adopted = %v, want %v", got, c.adopt)
			}
		})
	}
}

// A directory or link recorded before the sync made it (the host agent may
// die before the record with its inode) takes head's vid by type, and a link
// by its target too, so the mount's next commit never carries it as the
// mount's own.
func TestVolAdoptOpsTakesCopiesRecordedAhead(t *testing.T) {
	head := "01J0000000000000000000000A"
	pending := []vold.AdoptEntry{
		{Path: "d", Vid: head, Dir: true, Pending: true},
		{Path: "ln", Vid: head, Target: "a/b", Pending: true},
		{Path: "f", Vid: head, Dir: true, Pending: true},
	}
	for _, c := range []struct {
		name  string
		entry *volimg.Entry
		adopt bool
	}{
		{"a directory", &volimg.Entry{Path: "d", Type: volimg.TypeDir, Ino: 7}, true},
		{"the link it recorded", &volimg.Entry{Path: "ln", Type: volimg.TypeSymlink, Target: "a/b", Size: 3, Ino: 9}, true},
		{"a link repointed since", &volimg.Entry{Path: "ln", Type: volimg.TypeSymlink, Target: "a/bc", Size: 4, Ino: 9}, false},
		{"another link of the same length", &volimg.Entry{Path: "ln", Type: volimg.TypeSymlink, Target: "a/c", Size: 3, Ino: 9}, false},
		{"a file where it recorded a directory", &volimg.Entry{Path: "f", Type: volimg.TypeFile, Size: 1, Ino: 5}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			volAdoptOps([]volimg.EntryOp{{Path: c.entry.Path, Entry: c.entry}}, pending, nil)
			if got := volimg.VidString(c.entry.Vid) == head; got != c.adopt {
				t.Fatalf("adopted = %v, want %v", got, c.adopt)
			}
		})
	}
}

// A sync that ends after it recorded head's new link, and before it hears that
// the link was made, has left either that link or none. A link that a program
// makes there then is its own, also one of the same length: the next commit
// brings it to head.
func TestVolSyncEndsBeforeItsLink(t *testing.T) {
	const sbx, mount, commit = "sbx_ahead", "vm_ahead", "vc_01J00000000000000000000009"
	ctx := context.Background()
	for _, tc := range []struct {
		head, to string // where the link of head points, and the one that is there then
		own      bool
	}{
		{"ab", "ab", false}, {"ab", "cd", true}, {"ab", "abc", true},
		{"\xff", "\ufffd", false}, {"\xff", "\ufffda", true}, // the sync makes the first
	} {
		t.Run(fmt.Sprintf("%q %q", tc.head, tc.to), func(t *testing.T) {
			to, own := tc.to, tc.own
			d := newSwapDrive(t, sbx, mount)
			root := &volimg.Entry{Type: volimg.TypeDir, Mode: 0o40755}
			link := func(to string, vid [16]byte) *volimg.Entry {
				return &volimg.Entry{Path: "x", Type: volimg.TypeSymlink, Mode: 0o120777, Size: uint64(len(to)), Target: to, Vid: vid}
			}
			head := link(tc.head, [16]byte{2})
			d.base, d.head = d.commit("vc_base"), d.commit("vc_head", head)
			var ended atomic.Bool
			var records []vold.AdoptEntry
			d.rig.adopt = func(r *http.Request) {
				var b struct{ Adopt []vold.AdoptEntry }
				_ = json.NewDecoder(r.Body).Decode(&b)
				records = append(records, b.Adopt...)
				ended.Store(true)
			}
			fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
				switch {
				case ended.Load():
				case string(req["op"]) == `"exec"`:
					volGuestExec(req, c)
				default:
					_ = writeJSON(c, volGuestResp{OK: true, Caps: []string{vold.GuestCap}})
				}
			})
			if r, msg := d.rig.run(); msg == "" && r["deferred"] == nil || len(records) != 1 {
				t.Fatalf("the sync went on: %v, recorded %+v", r, records)
			}

			e := link(to, volimg.VidOf(commit)) // what is there at the next commit
			ops := []volimg.EntryOp{{Path: "x", Entry: e}}
			volAdoptOps(ops, records, nil)
			base, err := volimg.WriteIndex(ctx, d.st, "org_settle", nil, []volimg.EntryOp{{Entry: root}})
			if err != nil {
				t.Fatal(err)
			}
			if foreign, _ := volForeignOnly(ctx, base, ops, commit, records, true); foreign == own {
				t.Errorf("settled without a merge: %v", foreign)
			}
			at := volimg.NewHeadView(volHeadMap{"": root, "x": head})
			if _, err := volimg.PlanJobOpts(ctx, at, volHeadMap{"": root}, volHeadMap{"": root, "x": e}, []volimg.Change{{Path: "x", M: e}}, "",
				volimg.PlanOpts{KeepBoth: true, SideVid: volimg.VidOf(commit)}); err != nil {
				t.Fatal(err)
			}
			want := tc.head
			if own {
				want = to
			}
			if x, _, _ := at.Lookup(ctx, "x"); x == nil || x.Target != want {
				t.Errorf("head has %+v, want a link to %q", x, want)
			}
		})
	}
}

// A directory's metadata step never makes the directory: one the guest
// removed under the sync stays removed.
func TestVolDirMetaLeavesAMissingDirectoryAlone(t *testing.T) {
	root := t.TempDir()
	run := func(p string) {
		script := `[ -d "$3" ] && [ ! -L "$3" ] || exit 0; ` + volMetaScript(false, 0o775)
		if out, err := exec.Command("sh", "-c", script, "sh", "0:0", "775", p).CombinedOutput(); err != nil {
			t.Fatalf("%s: %v %s", p, err, out)
		}
	}
	gone := filepath.Join(root, "gone")
	run(gone)
	if _, err := os.Lstat(gone); !os.IsNotExist(err) {
		t.Fatalf("a removed directory was made again: %v", err)
	}
	here := filepath.Join(root, "here")
	if err := os.Mkdir(here, 0o755); err != nil {
		t.Fatal(err)
	}
	run(here)
	if st, _ := os.Stat(here); st.Mode().Perm() != 0o775 {
		t.Fatalf("mode = %o, want 775", st.Mode().Perm())
	}
}

// A sync's staged temp files and unreported adoptions outlive the host agent.
func TestVolSyncStateSurvivesARestart(t *testing.T) {
	defer func(d string) { dataRoot = d }(dataRoot)
	dataRoot = t.TempDir()
	const id = "vm_test_restart"
	volNoteStaged(id, []string{"/d/a/.pt-repl.sync1.tmp", "/d/b/.pt-repl.sync2.tmp"}, true)
	volNoteAdopting(id, []vold.AdoptEntry{{Path: "a/x", Vid: "01J0000000000000000000000A", Size: 1}}, true)
	// What a new process has.
	volStagedMu.Lock()
	delete(volStagedTmps, id)
	volStagedMu.Unlock()
	volAdoptingMu.Lock()
	delete(volAdopting, id)
	volAdoptingMu.Unlock()
	volLoadSyncState(id)
	volStagedMu.Lock()
	n := len(volStagedTmps[id])
	volStagedMu.Unlock()
	volAdoptingMu.Lock()
	a := len(volAdopting[id])
	volAdoptingMu.Unlock()
	if n != 2 || a != 1 {
		t.Fatalf("after a restart: %d staged, %d adopting; want 2 and 1", n, a)
	}
	volNoteStaged(id, []string{"/d/a/.pt-repl.sync1.tmp", "/d/b/.pt-repl.sync2.tmp"}, false)
	volNoteAdopting(id, nil, false)
	for _, k := range []string{"staged", "adopting"} {
		if _, err := os.Stat(volSyncStatePath(id, k)); !os.IsNotExist(err) {
			t.Fatalf("%s state left on disk once settled: %v", k, err)
		}
	}
}

// A sync holds commits only around each step, so a commit can run while a
// chunk stages and (were the hold to lapse) between a chunk's records and its
// renames. The commit that sees only the staged temp indexes none of it and
// leaves the record for the copy alone; the next commit, which sees the
// renamed copy, gives it head's vid (no echo, no guest edit). A guest edit
// in the window (which the rename's guard then leaves in place) is settled
// as the guest's own, never adopted.
func TestVolAdoptRecordOutlivesACommitBeforeTheRename(t *testing.T) {
	head := "01J0000000000000000000000A"
	rec := []vold.AdoptEntry{{Path: "d/f", Vid: head, Size: 5, MtimeMs: 1000, Ino: 42}}
	// The commit in the window: the staged temp beside the path, and another
	// path the guest changed.
	tmp := &volimg.Entry{Path: "d/.pt-repl.sync18c0001.tmp", Type: volimg.TypeFile, Size: 5, MtimeNs: 1000 * 1_000_000, Ino: 42}
	other := &volimg.Entry{Path: "g", Type: volimg.TypeFile, Size: 1, MtimeNs: 7, Ino: 3}
	ops := volDropTransient([]volimg.EntryOp{{Path: tmp.Path, Entry: tmp}, {Path: "g", Entry: other}})
	if len(ops) != 1 || ops[0].Path != "g" {
		t.Fatalf("the staged temp reached the commit's ops: %+v", ops)
	}
	if settled := volAdoptOps(ops, rec, nil); len(settled) != 0 {
		t.Fatalf("a commit that never saw the copy settled %v", settled)
	}
	// The next commit: the renamed copy.
	copied := &volimg.Entry{Path: "d/f", Type: volimg.TypeFile, Size: 5, MtimeNs: 1000 * 1_000_000, Ino: 42}
	if settled := volAdoptOps([]volimg.EntryOp{{Path: "d/f", Entry: copied}}, rec, nil); len(settled) != 1 || volimg.VidString(copied.Vid) != head {
		t.Fatalf("the renamed copy was not adopted: settled=%v vid=%s", settled, volimg.VidString(copied.Vid))
	}
	// A guest edit at the path in the window: settled (dropped), not adopted.
	edit := &volimg.Entry{Path: "d/f", Type: volimg.TypeFile, Size: 9, MtimeNs: 2000 * 1_000_000, Ino: 42}
	if settled := volAdoptOps([]volimg.EntryOp{{Path: "d/f", Entry: edit}}, rec, nil); len(settled) != 1 || volimg.VidString(edit.Vid) == head {
		t.Fatalf("the guest's own edit: settled=%v vid=%s", settled, volimg.VidString(edit.Vid))
	}
}

// Head's deletes are recorded as head's before the guest removes anything:
// a sync cut off between the two (a host agent killed, a stop's commit)
// left removals with no record, which the next commit sent as the mount's
// own deletes.
func TestVolSyncRecordsHeadsDeletesFirst(t *testing.T) {
	ctx := context.Background()
	vid := func(s string) *volimg.Entry {
		e := &volimg.Entry{Type: volimg.TypeFile}
		copy(e.Vid[:], s)
		return e
	}
	dels := []volimg.Change{{Path: "a", Del: true, B: vid("1")}, {Path: "b", Del: true, B: vid("2")}}
	ops := []volGuardOp{{del: true, path: "a", expect: "x"}, {del: true, path: "b", expect: "y"}}
	var seq []string
	var recorded []vold.AdoptEntry
	record := func(_ context.Context, gone []vold.AdoptEntry) error {
		seq = append(seq, "record")
		recorded = append(recorded, gone...)
		return nil
	}
	killed := errors.New("killed")
	guarded := func(_ context.Context, got []volGuardOp) ([]volGuardResult, error) {
		seq = append(seq, "remove")
		return nil, killed // the agent dies with the removals done
	}
	if _, _, _, err := volSyncRemoveFiles(ctx, dels, ops, record, guarded); !errors.Is(err, killed) {
		t.Fatalf("err = %v", err)
	}
	if !reflect.DeepEqual(seq, []string{"record", "remove"}) {
		t.Fatalf("order = %v, want the record first", seq)
	}
	want := []vold.AdoptEntry{
		{Path: "a", Vid: volimg.VidString(dels[0].B.Vid), Gone: true},
		{Path: "b", Vid: volimg.VidString(dels[1].B.Vid), Gone: true},
	}
	if !reflect.DeepEqual(recorded, want) {
		t.Fatalf("recorded %+v, want %+v", recorded, want)
	}

	// A refused record removes nothing; a refused removal is kept.
	seq = nil
	if _, _, _, err := volSyncRemoveFiles(ctx, dels, ops, func(context.Context, []vold.AdoptEntry) error { return errors.New("vold down") }, guarded); err == nil || len(seq) != 0 {
		t.Fatalf("err = %v, steps %v: nothing may be removed unrecorded", err, seq)
	}
	three := append(ops, volGuardOp{del: true, path: "c", expect: "z"})
	a, k, ag, err := volSyncRemoveFiles(ctx, dels, three, nil, func(context.Context, []volGuardOp) ([]volGuardResult, error) {
		return []volGuardResult{{done: true}, {done: false}, {again: true}}, nil
	})
	if err != nil || a != 1 || k != 1 || ag != 1 {
		t.Fatalf("applied %d kept %d again %d err %v", a, k, ag, err)
	}
}

// A directory head holds as the mount's commit does but for its times is
// nothing to apply: kept, it came back on every sync of a converged mount.
func TestVolDropDirTimes(t *testing.T) {
	dir := func(vid string, mode uint32) *volimg.Entry {
		e := &volimg.Entry{Type: volimg.TypeDir, Mode: mode, MtimeNs: int64(len(vid))}
		copy(e.Vid[:], vid)
		return e
	}
	file := func(vid string) *volimg.Entry {
		e := &volimg.Entry{Type: volimg.TypeFile}
		copy(e.Vid[:], vid)
		return e
	}
	changes := []volimg.Change{
		{Path: "big", B: dir("1", 0o40755), M: dir("22", 0o40755)},    // times only: dropped
		{Path: "big/d1", B: dir("1", 0o40755), M: dir("22", 0o40755)}, // times only: dropped
		{Path: "mode", B: dir("1", 0o40755), M: dir("22", 0o40700)},   // mode changed: applied
		{Path: "k", B: dir("1", 0o40755), M: dir("22", 0o40755)},      // a change below: kept
		{Path: "k/sub", B: dir("1", 0o40755), M: dir("22", 0o40755)},  // the same, one level down
		{Path: "k/sub/new.txt", M: file("3")},                         // another mount's new file
		{Path: "new", M: dir("2", 0o40755)},                           // new in head
		{Path: "gone", Del: true, B: dir("1", 0o40755)},               // removed in head
		{Path: "was-file", B: file("1"), M: dir("2", 0o40755)},        // type change
	}
	var got []string
	for _, ch := range volDropDirTimes(slices.Clone(changes), nil) {
		got = append(got, ch.Path)
	}
	want := []string{"mode", "k", "k/sub", "k/sub/new.txt", "new", "gone", "was-file"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("kept %v, want %v", got, want)
	}
}

// Head's folder removals are recorded as head's before the guest removes
// them, as files are: unrecorded, the next commit sent an emptied folder's
// rmdir as this mount's own, and it could remove the folder another writer
// had made again.
func TestVolSyncRecordsHeadsFolderRemovalsFirst(t *testing.T) {
	ctx := context.Background()
	dir := func(s string) *volimg.Entry {
		e := &volimg.Entry{Type: volimg.TypeDir}
		copy(e.Vid[:], s)
		return e
	}
	var dels []volimg.Change
	for i := 0; i < volSyncYieldEvery+2; i++ {
		dels = append(dels, volimg.Change{Path: fmt.Sprintf("d%02d", i), Del: true, B: dir(fmt.Sprint(i))})
	}
	var seq []string
	recorded := map[string]string{}
	record := func(_ context.Context, gone []vold.AdoptEntry) error {
		for _, a := range gone {
			if !a.Gone {
				t.Fatalf("%s recorded as a copy", a.Path)
			}
			recorded[a.Path] = a.Vid
			seq = append(seq, "record "+a.Path)
		}
		return nil
	}
	decide := func(ch volimg.Change) (bool, bool) {
		switch ch.Path {
		case "d01":
			return false, true // the guest's newer work
		case "d02":
			return false, false // the log's, for the next sync
		}
		return true, false
	}
	rm := func(_ context.Context, ch volimg.Change) error {
		if _, ok := recorded[ch.Path]; !ok {
			t.Fatalf("%s removed before its record", ch.Path)
		}
		seq = append(seq, "rm "+ch.Path)
		if ch.Path == "d03" {
			return errors.New("directory not empty")
		}
		return nil
	}
	yields := 0
	a, k, err := volSyncRemoveDirs(ctx, dels, decide, record, rm, func() { yields++ })
	if err != nil || a != len(dels)-3 || k != 2 || yields != 1 {
		t.Fatalf("applied %d kept %d yields %d err %v", a, k, yields, err)
	}
	if _, ok := recorded["d01"]; ok || recorded["d00"] != volimg.VidString(dels[0].B.Vid) {
		t.Fatalf("records %v", recorded)
	}
	// A refused record removes nothing.
	n := 0
	_, _, err = volSyncRemoveDirs(ctx, dels, func(volimg.Change) (bool, bool) { return true, false },
		func(context.Context, []vold.AdoptEntry) error { return errors.New("vold down") },
		func(context.Context, volimg.Change) error { n++; return nil }, func() {})
	if err == nil || n != 0 {
		t.Fatalf("err %v, %d removed unrecorded", err, n)
	}
}

// A receiver's commit holds a writer's folder; the change log then removes it
// from the guest (the writer's rmdir), and the writer makes it again. The
// sync's diff sees the folder at both ends, only its version moved: taken as
// times alone (or as a removal of the guest's own), it was left out, the
// mount was handed head's folder anyway, and its next commit took that folder
// out of head for every mount, its writer's too. The sync makes it. A removal
// of the version head still holds stays, as does one with no log record (the
// guest's own).
func TestVolSyncMakesAFolderTheLogRemovedAndItsWriterMadeAgain(t *testing.T) {
	removed, remadeVid := vidAt(1_000, 'a'), vidAt(4_000, 'b')
	dir := func(vid string) *volimg.Entry {
		e := &volimg.Entry{Type: volimg.TypeDir, Mode: 0o40755}
		v, err := volimg.ParseULID(vid)
		if err != nil {
			t.Fatal(err)
		}
		e.Vid = v
		return e
	}
	changes := []volimg.Change{
		{Path: "w/e04", B: dir(removed), M: dir(remadeVid)}, // the log removed it; head's is newer
		{Path: "w/e05", B: dir(removed), M: dir(removed)},   // the log removed the version head still holds
		{Path: "w/e06", B: dir(removed), M: dir(remadeVid)}, // the guest removed it itself
	}
	logApplied := []vold.AdoptEntry{
		{Path: "w/e04", Vid: removed, Gone: true, LogAt: 1},
		{Path: "w/e05", Vid: removed, Gone: true, LogAt: 1},
	}
	remade := volLogRemadeFolders(changes, logApplied)
	if !reflect.DeepEqual(remade, map[string]bool{"w/e04": true}) {
		t.Fatalf("remade %v, want only w/e04", remade)
	}
	var kept []string
	for _, ch := range volDropDirTimes(slices.Clone(changes), remade) {
		kept = append(kept, ch.Path)
	}
	if !reflect.DeepEqual(kept, []string{"w/e04"}) {
		t.Fatalf("the sync applies %v, want w/e04 only", kept)
	}
	// None of them is in the guest: only e06's removal (the guest's own)
	// stays for its next commit.
	gone := volGoneDirs(changes, map[string]volLocal{})
	for p := range remade {
		delete(gone, p)
	}
	if !reflect.DeepEqual(gone, map[string]bool{"w/e05": true, "w/e06": true}) {
		t.Fatalf("left removed %v", gone)
	}
	if got := volLogRemadeFolders(changes, nil); len(got) != 0 {
		t.Fatalf("remade %v with no log records", got)
	}
}

// The log removes a folder at v1, a sync makes head's v2 and the mount
// commits it (its commit holds v2), and the user then removes it. The log's
// record of the v1 removal still lives: the next sync must not make the
// folder again over the user's rmdir.
func TestVolSyncKeepsTheUsersRemovalOfAFolderTheLogRemovedEarlier(t *testing.T) {
	v1, v2, v3 := vidAt(1_000, 'a'), vidAt(2_000, 'b'), vidAt(3_000, 'c')
	dir := func(vid string) *volimg.Entry {
		v, err := volimg.ParseULID(vid)
		if err != nil {
			t.Fatal(err)
		}
		return &volimg.Entry{Type: volimg.TypeDir, Mode: 0o40755, Vid: v}
	}
	changes := []volimg.Change{{Path: "w/d", B: dir(v2), M: dir(v3)}}
	logApplied := []vold.AdoptEntry{{Path: "w/d", Vid: v1, Gone: true, LogAt: 1}}
	if remade := volLogRemadeFolders(changes, logApplied); len(remade) != 0 {
		t.Fatalf("remade %v over the user's removal of the committed folder", remade)
	}
	if kept := volDropDirTimes(slices.Clone(changes), nil); len(kept) != 0 {
		t.Fatalf("applies %v", kept)
	}
	if gone := volGoneDirs(changes, map[string]volLocal{}); !gone["w/d"] {
		t.Fatalf("the user's removal does not stay: %v", gone)
	}
}
