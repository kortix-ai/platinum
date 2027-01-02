package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// goneSeq is one way in which head's removal of a file comes to a mount, and
// what happens until its next save is merged.
type goneSeq struct {
	op     string // another mount moved d to c ("move"), over a c ("move over"), removed it ("removal"), or removed it and its log ("database")
	via    string // brought by the "log" or a "sync"
	answer string // the guest "answered", was "lost", "lost, asked again", or "refused"
	disk   string // the mount is "warm", reopened "cold", or that and the guest's disk is as before: "cold, undone"
	volume string // the volume is at the "removal", or restored to the version "before" it or to an "older" one
	own    string // what the program does with the file: "nothing", see run
	file   bool   // it makes a file of its own too
}

// goneAbout is which file a goneSeq's program changed, and what its saves said.
type goneAbout struct{ it, saves string }

// goneRecords are a mount's records, by the daemon's rules.
type goneRecords map[string]vold.AdoptEntry

func (r goneRecords) take(adopt, placed []vold.AdoptEntry) {
	same := func(p string, e vold.AdoptEntry) bool {
		e.PlacedAt, e.CtimeNs = r[p].PlacedAt, r[p].CtimeNs
		_, ok := r[p]
		return ok && r[p] == e
	}
	for _, e := range adopt {
		if cur := r[e.Path]; e.Refused {
			if cur.Gone && cur.Vid == e.Vid {
				delete(r, e.Path)
			}
		} else if !same(e.Path, e) {
			r[e.Path] = e
		}
	}
	for _, e := range placed {
		if same(e.Path, e) {
			e.PlacedAt = 1
			r[e.Path] = e
		}
	}
}

// posted takes the records that a request to the daemon carries.
func (r goneRecords) posted(req *http.Request) {
	if !strings.HasSuffix(req.URL.Path, "/adopt") && !strings.HasSuffix(req.URL.Path, "/placed") {
		return
	}
	b, _ := io.ReadAll(req.Body)
	req.Body = io.NopCloser(bytes.NewReader(b))
	var body struct{ Adopt, Placed []vold.AdoptEntry }
	_ = json.Unmarshal(b, &body)
	r.take(body.Adopt, body.Placed)
}

func (s goneSeq) run(t *testing.T, i int) (got, had map[string]uint64, about goneAbout) {
	sbx, mount := fmt.Sprintf("sbx_gone%d", i), fmt.Sprintf("vm_gone%d", i)
	dr, ctx := newSwapDrive(t, sbx, mount), context.Background()
	info := dr.rig.info
	dr.rig.info = func(mi *vold.MountInfo) { info(mi); mi.Policy.DriveLog = true }
	start := time.Now().UnixMilli() - 60_000
	version := func(n int) [16]byte { v, _ := volimg.ParseULID(vidAt(start+int64(n)*1000, 'v')); return v }
	list := func(m map[string]*volimg.Entry) (es []*volimg.Entry) {
		for _, e := range m {
			es = append(es, e)
		}
		return es
	}
	guest := func() map[string]*volimg.Entry {
		m := map[string]*volimg.Entry{}
		_ = filepath.WalkDir(dr.root, func(p string, _ fs.DirEntry, err error) error {
			if rel, _ := filepath.Rel(dr.root, p); err == nil && rel != "." {
				s := swapStamp(t, p)
				m[rel] = &volimg.Entry{Path: rel, Type: volimg.TypeFile, Mode: 0o100644, Size: uint64(s.Size), Ino: s.Ino, MtimeNs: s.MtimeNs, CtimeNs: s.CtimeNs}
			}
			return err
		})
		return m
	}
	write := func(p string, n int) {
		if err := os.WriteFile(filepath.Join(dr.root, p), make([]byte, n), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	write("d", 4)
	if s.op == "move over" {
		write("c", 3)
	}
	if s.op == "database" {
		write("d-wal", 6)
	}
	before := guest()
	for _, e := range before {
		e.Vid = version(0)
	}
	dr.base = dr.commit("vc_base", list(before)...)
	after := maps.Clone(before)
	delete(after, "d")
	delete(after, "d-wal")
	entry := volLogEntry{Seq: 1, Path: "d", Op: "del", BaseVid: volimg.VidString(version(0))}
	if strings.HasPrefix(s.op, "move") {
		moved := *before["d"]
		moved.Path, moved.Vid, after["c"] = "c", version(1), &moved
		entry = volLogEntry{Seq: 1, Path: "c", Op: "mv", Vid: volimg.VidString(moved.Vid), SrcPath: "d", SrcBaseVid: entry.BaseVid, Commit: dr.commit("vc_mv", &moved)}
		if before["c"] != nil {
			entry.BaseVid = volimg.VidString(version(0))
		}
	}

	var mu sync.Mutex
	records := goneRecords{}
	dr.rig.posted = func(r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		records.posted(r)
	}
	answer := s.answer
	goneGuest(t, sbx, func() string {
		mu.Lock()
		defer mu.Unlock()
		a := answer
		if strings.HasPrefix(a, "lost") {
			answer = "answered"
		}
		return a
	})
	sync := func(id string, m map[string]*volimg.Entry) string {
		dr.head = dr.commit(id, list(m)...)
		_, msg := dr.rig.run()
		return msg
	}
	bring := func() (msg string) {
		if s.via == "sync" {
			return sync("vc_head", after)
		}
		st := &volLogRunState{gate: volLogGate{mountID: mount}}
		defer st.gate.drop()
		if _, _, err := volLogApply(ctx, st, sbx, mount, volLogFold(nil, []volLogEntry{entry}), 0, func() bool { return false }); err != nil {
			msg = err.Error()
		}
		return msg
	}
	if msg := bring(); msg != "" && s.answer == "answered" {
		t.Fatal(msg)
	}
	if s.answer == "lost, asked again" {
		if msg := bring(); msg != "" {
			t.Fatal(msg)
		}
	}
	mu.Lock()
	answer = "answered"
	if s.disk != "warm" {
		for p, e := range records {
			e.PlacedAt = 0
			records[p] = e
		}
	}
	mu.Unlock()
	base := before
	if s.disk == "cold, undone" {
		for p := range guest() {
			_ = os.Remove(filepath.Join(dr.root, p))
		}
		for p, e := range before {
			write(p, int(e.Size))
			_ = os.Chtimes(filepath.Join(dr.root, p), time.Unix(0, e.MtimeNs), time.Unix(0, e.MtimeNs))
			st := swapStamp(t, filepath.Join(dr.root, p))
			e.Ino, e.CtimeNs = st.Ino, st.CtimeNs
		}
		dr.base = dr.commit("vc_base", list(before)...)
	}
	volume := map[string]*volimg.Entry{}
	switch s.volume {
	case "before":
		volume = maps.Clone(before)
	case "removal":
		volume = maps.Clone(after)
	case "older":
		old := *before["d"]
		old.Vid, old.Size, old.MtimeNs = version(-1), 5, old.MtimeNs-5e9
		volume["d"] = &old
	}

	// save is a save as the host makes it, merged as the gateway plans it.
	saves, baseVid := 0, version(0)
	save := func() {
		saves++
		id := fmt.Sprintf("vc_7ZZZZZZZZZ000000000000000%d", saves)
		side := guest()
		var ops []volimg.EntryOp
		for p, e := range side {
			if o := base[p]; o != nil && o.Ino == e.Ino && o.Size == e.Size && o.MtimeNs == e.MtimeNs && o.CtimeNs == e.CtimeNs {
				side[p] = o
				continue
			}
			e.Vid = volimg.VidOf(id)
			ops = append(ops, volimg.EntryOp{Entry: e})
		}
		for p := range base {
			if side[p] == nil {
				ops = append(ops, volimg.EntryOp{Del: true, Path: p})
			}
		}
		mu.Lock()
		defer mu.Unlock()
		var adopt []vold.AdoptEntry
		for _, e := range records {
			adopt = append(adopt, e)
		}
		decided := volAdoptOps(ops, adopt, nil)
		removed, settled, err := volRemovedCopies(adopt, decided, func(p string) (bool, error) { return side[p] != nil, nil })
		if err != nil {
			t.Fatal(err)
		}
		b, m, head := nsIndex(t, list(base)...), nsIndex(t, list(side)...), volimg.NewHeadView(nsIndex(t, list(volume)...))
		foreignOnly, _ := volForeignOnly(ctx, b, ops, id, adopt, true)
		named := volForeignRemoved(ops, adopt)
		about.saves += fmt.Sprintf("foreign only %v, removed %v, named %v, records %+v; ", foreignOnly, removed, named, adopt)
		if !foreignOnly || len(removed) > 0 {
			changes, err := volimg.Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			f := volimg.ForeignRemoved{}
			for _, p := range named {
				f[p] = true
			}
			own, foreign := f.Split(changes)
			o := volimg.PlanOpts{SideVid: volimg.VidOf(id), KeepBoth: true, BaseVid: baseVid}
			for _, r := range removed {
				v, _ := volimg.ParseULID(r.Vid)
				o.Removed = append(o.Removed, volimg.RemovedCopy{Path: r.Path, Vid: v})
			}
			if _, err := volimg.PlanJobOpts(ctx, head, volimg.Without(b, foreign), m, own, "", o); err != nil {
				t.Fatal(err)
			}
		}
		kids, err := head.Children(ctx, "", "", 0)
		if err != nil {
			t.Fatal(err)
		}
		clear(volume)
		for _, e := range kids {
			volume[e.Path] = &e
		}
		for _, p := range append(decided, settled...) {
			delete(records, p)
		}
		base, baseVid, dr.base = side, volimg.VidOf(id), dr.commit(id, list(side)...)
	}
	about.it = "d"
	if g := guest(); g["d"] == nil && g["c"] != nil {
		about.it = "c"
	}
	rm := func(p string) { _ = os.Remove(filepath.Join(dr.root, p)) }
	bringBack := func() {
		volSyncedForget(mount)
		volLogMu.Lock() // the minute has passed in which a sync keeps off a path the change log changed
		delete(volLogRecs, mount)
		volLogMu.Unlock()
		if msg := sync("vc_restored", volume); msg != "" {
			t.Fatal(msg)
		}
		if guest()["d"] == nil {
			t.Fatalf("%+v: the sync did not bring d", s)
		}
	}
	had = sizes(volume)
	if s.file {
		write("own", 7)
	}
	switch s.own {
	case "deletes":
		rm(about.it)
		rm("d-wal")
	case "writes":
		write(about.it, 8)
	case "makes, saves, deletes":
		write("d", 9)
		save()
		rm("d")
	case "saves, syncs, deletes":
		save()
		bringBack()
		rm("d")
	case "makes, deletes, and again":
		if guest()["d"] == nil {
			write("d", 9)
		}
		rm("d")
		if save(); volume["d"] != nil {
			bringBack()
			rm("d")
		}
	}
	save()
	return sizes(volume), had, about
}

func sizes(m map[string]*volimg.Entry) map[string]uint64 {
	out := map[string]uint64{}
	for p, e := range m {
		out[p] = e.Size
	}
	return out
}

// Whatever became of the removal in the guest, a save never takes a file from
// the volume that nobody here deleted.
func TestVolSaveNeverRemovesARestoredFile(t *testing.T) {
	i := 0
	for _, op := range []string{"move", "move over", "removal"} {
		for _, via := range []string{"log", "sync"} {
			for _, answer := range []string{"answered", "lost", "lost, asked again", "refused"} {
				for _, disk := range []string{"warm", "cold", "cold, undone"} {
					for _, volume := range []string{"before", "older"} {
						for _, own := range []string{"nothing", "deletes", "writes"} {
							s := goneSeq{op: op, via: via, answer: answer, disk: disk, volume: volume, own: own, file: own == "nothing"}
							i++
							got, had, about := s.run(t, i)
							for p, size := range had {
								if own != "nothing" && p == about.it {
									continue // the program's own
								}
								if got[p] != size {
									t.Errorf("%+v: the volume had %v, and has %v (%s)", s, had, got, about.saves)
									break
								}
							}
						}
					}
				}
			}
		}
	}
}

// A database goes as one set, with its -wal: both are kept for it, or neither.
func TestVolSaveNeverRemovesARestoredDatabase(t *testing.T) {
	i := 30_000
	for _, answer := range []string{"answered", "lost", "lost, asked again", "refused"} {
		for _, disk := range []string{"warm", "cold", "cold, undone"} {
			for _, own := range []string{"nothing", "deletes"} {
				s := goneSeq{op: "database", via: "sync", answer: answer, disk: disk, volume: "before", own: own, file: true}
				i++
				got, had, about := s.run(t, i)
				want := "map[d:4 d-wal:6 own:7]"
				if own == "deletes" && answer == "refused" {
					want = "map[own:7]"
				}
				if fmt.Sprint(got) != want {
					t.Errorf("%+v: the volume had %v, and has %v, want %s (%s)", s, had, got, want, about.saves)
				}
			}
		}
	}
}

// And what the program deleted itself goes, also after a removal of the same
// file came from the volume.
func TestVolSaveTakesWhatTheProgramDeleted(t *testing.T) {
	for i, c := range []struct {
		goneSeq
		want string
	}{
		// The file that was moved here.
		{goneSeq{op: "move", volume: "removal", own: "deletes"}, "map[own:7]"},
		{goneSeq{op: "move over", volume: "before", own: "deletes"}, "map[d:4 own:7]"},
		// It made the removed file again, and deleted that.
		{goneSeq{op: "move", volume: "before", own: "makes, saves, deletes"}, "map[own:7]"},
		{goneSeq{op: "removal", volume: "before", own: "makes, saves, deletes"}, "map[own:7]"},
		{goneSeq{op: "removal", volume: "removal", own: "makes, saves, deletes"}, "map[own:7]"},
		// It deleted the file that was restored, after a sync brought that.
		{goneSeq{op: "move", volume: "before", own: "saves, syncs, deletes"}, "map[own:7]"},
		{goneSeq{op: "removal", volume: "before", own: "saves, syncs, deletes"}, "map[own:7]"},
		{goneSeq{op: "removal", volume: "older", own: "saves, syncs, deletes"}, "map[own:7]"},
		// The guest had refused the removal, so the file was still there.
		{goneSeq{op: "removal", volume: "before", own: "deletes", answer: "refused"}, "map[own:7]"},
		{goneSeq{op: "removal", volume: "before", own: "deletes", answer: "refused", via: "log"}, "map[own:7]"},
		{goneSeq{op: "removal", volume: "before", own: "deletes", answer: "refused", disk: "cold"}, "map[own:7]"},
		{goneSeq{op: "move", volume: "before", own: "deletes", answer: "refused", via: "log"}, "map[own:7]"},
	} {
		c.via, c.answer, c.disk, c.file = cmp.Or(c.via, "sync"), cmp.Or(c.answer, "answered"), cmp.Or(c.disk, "warm"), true
		got, had, about := c.run(t, 10_000+i)
		if fmt.Sprint(got) != c.want {
			t.Errorf("%+v: the volume had %v, and has %v, want %s (%s)", c.goneSeq, had, got, c.want, about.saves)
		}
	}
}

// Whatever became of the removal in the guest: a program that wants the file
// gone deletes it twice at the most.
func TestVolSaveTakesTheSecondDeleteAtTheLatest(t *testing.T) {
	i := 20_000
	for _, op := range []string{"move", "move over", "removal"} {
		for _, via := range []string{"log", "sync"} {
			for _, answer := range []string{"answered", "lost", "lost, asked again", "refused"} {
				for _, disk := range []string{"warm", "cold", "cold, undone"} {
					for _, volume := range []string{"before", "older"} {
						s := goneSeq{op: op, via: via, answer: answer, disk: disk, volume: volume, own: "makes, deletes, and again", file: true}
						i++
						if got, had, about := s.run(t, i); got["d"] != 0 {
							t.Errorf("%+v: the volume had %v, and has %v (%s)", s, had, got, about.saves)
						}
					}
				}
			}
		}
	}
}

// A folder is as a file: the guest's own answer that it kept it takes back the
// record of the removal, and a lost answer does not.
func TestVolFolderTheGuestKeptLeavesNoRecord(t *testing.T) {
	for i, via := range []string{"log", "sync"} {
		for j, answer := range []string{"answered", "lost", "refused"} {
			t.Run(via+", "+answer, func(t *testing.T) {
				n := 10*i + j
				sbx, mount := fmt.Sprintf("sbx_dir%d", n), fmt.Sprintf("vm_dir%d", n)
				dr := newSwapDrive(t, sbx, mount)
				info := dr.rig.info
				dr.rig.info = func(mi *vold.MountInfo) { info(mi); mi.Policy.DriveLog = true }
				p := filepath.Join(dr.root, "d")
				if err := os.Mkdir(p, 0o755); err != nil {
					t.Fatal(err)
				}
				st, vid := swapStamp(t, p), vidAt(time.Now().UnixMilli()-60_000, 'v')
				d := &volimg.Entry{Path: "d", Type: volimg.TypeDir, Mode: 0o40755, Ino: st.Ino, MtimeNs: st.MtimeNs, CtimeNs: st.CtimeNs}
				d.Vid, _ = volimg.ParseULID(vid)
				dr.base = dr.commit("vc_base", d)
				records := goneRecords{}
				dr.rig.posted = records.posted
				goneGuest(t, sbx, func() string { return answer })
				if via == "sync" {
					dr.head = dr.commit("vc_head")
					dr.rig.run()
				} else {
					st := &volLogRunState{gate: volLogGate{mountID: mount}}
					defer st.gate.drop()
					_, _, _ = volLogApply(context.Background(), st, sbx, mount,
						volLogFold(nil, []volLogEntry{{Seq: 1, Path: "d", Op: "rmdir", BaseVid: vid}}), 0, func() bool { return false })
				}
				_, err := os.Lstat(p)
				if gone := os.IsNotExist(err); gone != (answer != "refused") {
					t.Errorf("the folder is gone: %v (%v)", gone, err)
				}
				if got := records["d"].Gone; got != (answer != "refused") {
					t.Errorf("recorded as head's removal: %v, records %+v", got, records)
				}
			})
		}
	}
}

// goneGuest makes what it is asked, really; how says whether it answers.
func goneGuest(t *testing.T, sbx string, how func() string) {
	fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
		var op string
		_ = json.Unmarshal(req["op"], &op)
		switch op {
		case "agent_info":
			_ = writeJSON(c, volGuestResp{OK: true, Caps: []string{vold.GuestCap, volGuestStageCap, volGuestSwapCap}})
		case "stage_files":
			var files []volStageFileReq
			_ = json.Unmarshal(req["files"], &files)
			for _, f := range files {
				b := make([]byte, f.Size)
				_, _ = io.ReadFull(c, b)
				_ = os.WriteFile(f.Path, b, 0o644)
				if f.MtimeNs != 0 {
					_ = os.Chtimes(f.Path, time.Unix(0, f.MtimeNs), time.Unix(0, f.MtimeNs))
				}
			}
			_ = writeJSON(c, volGuestFileResp{OK: true, Results: make([]string, len(files))})
		case "swap_files":
			var swaps []volSwapReq
			_ = json.Unmarshal(req["swaps"], &swaps)
			a := how()
			var lines []string
			for _, f := range swaps {
				if a == "refused" {
					lines = append(lines, "BUSY")
				} else if f.Del {
					_ = os.Remove(f.Path)
					lines = append(lines, "DEL")
				} else if err := os.Rename(f.Tmp, f.Path); err != nil {
					lines = append(lines, "KEPT")
				} else {
					lines = append(lines, fmt.Sprintf("OK %d", swapStamp(t, f.Path).CtimeNs))
				}
			}
			if !strings.HasPrefix(a, "lost") {
				_ = writeJSON(c, volGuestFileResp{OK: true, Results: lines})
			}
		case "delete_path":
			var p string
			_ = json.Unmarshal(req["path"], &p)
			a, res := how(), volGuestFileResp{OK: true}
			if a == "refused" {
				res = volGuestFileResp{Error: "directory not empty"}
			} else {
				_ = os.Remove(p)
			}
			if !strings.HasPrefix(a, "lost") {
				_ = writeJSON(c, res)
			}
		case "exec":
			var cmd []string
			_ = json.Unmarshal(req["cmd"], &cmd)
			a := "answered"
			if len(cmd) > 2 && (cmd[2] == volNSScript || cmd[2] == volSQLiteScript) {
				a = how()
			}
			if a == "refused" && cmd[2] == volSQLiteScript {
				for _, p := range cmd {
					if f, err := os.Open(p); err == nil {
						defer f.Close() // a program has the database open
					}
				}
			} else if a == "refused" {
				_ = writeJSON(c, volGuestFileResp{OK: true, Stdout: "KEPT\n"})
				return
			}
			in, out := net.Pipe()
			go func() { volGuestExec(req, in); in.Close() }()
			b, _ := io.ReadAll(out)
			if !strings.HasPrefix(a, "lost") {
				_, _ = c.Write(b)
			}
		default:
			t.Errorf("asked %s", op)
			_ = writeJSON(c, volGuestFileResp{Error: "unknown op: " + op})
		}
	})
}
