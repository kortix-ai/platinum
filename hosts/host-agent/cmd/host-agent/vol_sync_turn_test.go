package main

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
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

// A path that is something else at head by now becomes that here, and what a
// program does with it meanwhile stays: the file is its own then, or it goes
// on writing to a conflict copy. What head has below a folder that cannot be
// made waits, and the rest of the sync does not.
func TestVolSyncPathThatBecameSomethingElse(t *testing.T) {
	const sbx, mount = "sbx_turn", "vm_turn"
	const folder = "x/ x/kid.db=SQL x/more/ x/more/link->to"
	mine := func(x string) error { return os.WriteFile(x, []byte("mine"), 0o644) }
	saved := func(x string) error { // by a rename, as an editor does
		if err := os.WriteFile(x+".new", []byte("mine"), 0o644); err != nil {
			return err
		}
		return os.Rename(x+".new", x)
	}
	never := func(string) error { return errors.New("asked to make it all the same") }
	for _, tc := range []struct {
		name     string
		was, now string // what x is in this mount's commit, and at head: a folder, a link, a file
		answers  string // the agent's. Empty: an older one
		when     string // the program comes before this step
		program  func(x string) error
		want     string
		result   [2]int // applied, and behind: it is synced again
	}{
		{"file to folder", "old", "/", "DEL", "", nil, folder, [2]int{4, 0}},
		{"file to link", "old", "->to", "DEL", "", nil, "x->to", [2]int{1, 0}},
		{"link to folder", "->me", "/", "DEL", "", nil, folder, [2]int{4, 0}},
		{"link to link", "->me", "->to", "", "", nil, "x->to", [2]int{1, 0}},
		{"folder to link", "/", "->to", "", "", nil, "x->to", [2]int{1, 0}},
		{"folder to file", "/", "new", "OK", "", nil, "x=new", [2]int{1, 0}},
		{"new link", "", "->to", "", "", nil, "x->to", [2]int{1, 0}},
		{"an older agent, to folder", "old", "/", "", "", nil, folder, [2]int{4, 0}},
		{"an older agent, to link", "old", "->to", "", "", nil, "x->to", [2]int{1, 0}},

		{"open, to folder", "old", "/", "BUSY", "mkdir", never, "x=old", [2]int{0, 1}},
		{"open, to link", "old", "->to", "BUSY", "link", never, "x=old", [2]int{0, 1}},
		{"open for long, to folder", "old", "/", "BUSY, COPY DEL", "", nil, folder + " x (conflict)=old", [2]int{4, 0}},
		{"open for long, to link", "old", "->to", "BUSY, COPY DEL", "", nil, "x->to x (conflict)=old", [2]int{1, 0}},
		{"a database open for long", "old", "/", "BUSY, BUSY BUSY", "", nil, "x=old", [2]int{0, 1}},
		{"open for long, and written to at the end", "old", "/", "BUSY, COPY KEPT", "", nil, "x= x (conflict)=old", [2]int{0, 0}},
		{"changed before it is removed", "old", "/", "KEPT", "", nil, "x=old", [2]int{0, 0}},
		{"changed before it is removed, an older agent", "old", "->to", "", "D", mine, "x=mine", [2]int{0, 0}},
		{"changed before the sync", "old", "/", "", "commit", mine, "x=mine", [2]int{0, 0}},

		{"made again before the folder", "old", "/", "DEL", "mkdir", mine, "x=mine", [2]int{0, 0}},
		{"made again before the link", "old", "->to", "DEL", "link", mine, "x=mine", [2]int{0, 0}},
		{"made again before the file", "/", "new", "KEPT", "swap", mine, "x=mine", [2]int{0, 0}},
		{"made before the new link", "", "->to", "", "link", mine, "x=mine", [2]int{0, 0}},
		{"another link before the new one", "", "->to", "", "link", func(x string) error { return os.Symlink("me", x) }, "x->me", [2]int{0, 0}},
		{"a folder before the new link", "", "->to", "", "link", func(x string) error { return os.Mkdir(x, 0o755) }, "x/", [2]int{0, 0}},
		{"a file in the place of the link", "->me", "->to", "", "link", saved, "x=mine", [2]int{0, 0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newSwapDrive(t, sbx, mount)
			x := filepath.Join(d.root, "x")
			entries := func(what string, vid byte) []*volimg.Entry {
				v := [16]byte{vid}
				link := func(p, to string) *volimg.Entry {
					return &volimg.Entry{Path: p, Type: volimg.TypeSymlink, Mode: 0o120777, Size: uint64(len(to)), Target: to, Vid: v}
				}
				to, isLink := strings.CutPrefix(what, "->")
				switch {
				case what == "":
					return nil
				case isLink:
					return []*volimg.Entry{link("x", to)}
				case what == "/" && vid == 1:
					return []*volimg.Entry{{Path: "x", Type: volimg.TypeDir, Mode: 0o40755, Vid: v}}
				case what == "/":
					es := []*volimg.Entry{{Path: "x", Type: volimg.TypeDir, Mode: 0o40755, Vid: v}, d.with("x/kid.db", vid, []byte("SQL")),
						{Path: "x/more", Type: volimg.TypeDir, Mode: 0o40755, Vid: v}, link("x/more/link", "to")}
					if tc.result[0] == 0 { // a database, which goes its own way
						es = append(es, d.with("x/kid.db-wal", vid, []byte("log")))
					}
					return es
				}
				return []*volimg.Entry{d.with("x", vid, []byte(what))}
			}
			base := entries(tc.was, 1)
			switch {
			case tc.was == "/":
				_ = os.Mkdir(x, 0o755)
			case strings.HasPrefix(tc.was, "->"):
				_ = os.Symlink(tc.was[2:], x)
			case tc.was != "":
				d.here(base[0], []byte(tc.was))
			}
			d.base, d.head = d.commit("vc_base", base...), d.commit("vc_head", entries(tc.now, 2)...)

			var mu sync.Mutex
			records := map[string]vold.AdoptEntry{}
			d.rig.adopt = func(r *http.Request) {
				var b struct{ Adopt []vold.AdoptEntry }
				_ = json.NewDecoder(r.Body).Decode(&b)
				mu.Lock()
				defer mu.Unlock()
				for _, a := range b.Adopt {
					records[a.Path] = a
				}
			}
			before := func(step string) {
				if tc.program != nil && step == tc.when {
					if err := tc.program(x); err != nil {
						t.Error(err)
					}
				}
			}
			d.rig.commit = func(w http.ResponseWriter, _ *http.Request) {
				before("commit")
				_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_base", Outcome: "noop", HeadCommitID: "vc_base"})
			}
			rounds := strings.Split(tc.answers, ", ")
			var answers []string
			turnGuest(t, sbx, tc.answers != "", before, func(f volSwapReq) string {
				if len(answers) == 0 || filepath.Dir(f.Path) != d.root {
					return "OK"
				}
				said := answers[0]
				answers = answers[1:]
				if f.Expect != nil && (swapStamp(t, f.Path).Ino != f.Expect.Ino || swapStamp(t, f.Path).Size != f.Expect.Size) {
					t.Errorf("%+v expects %+v, there is %+v", f, f.Expect, swapStamp(t, f.Path))
				} else if said == "COPY" && !f.Force {
					t.Error("not to be done with the file open")
				}
				return said
			})
			var r map[string]any
			for i, round := range rounds {
				if answers = strings.Fields(round); i > 0 {
					defer func(d time.Duration) { volSwapBusyFor = d }(volSwapBusyFor)
					volSwapBusyFor = 0
				}
				r = d.rig.sync(t)
			}
			behind, _ := r["behind"].(int)
			if got := [2]int{r["applied"].(int), behind}; got != tc.result || (r["mountedCommitId"] == nil) != (behind > 0) {
				t.Errorf("result %v, want %v applied and behind", r, tc.result)
			}
			var tree []string
			_ = filepath.WalkDir(d.root, func(p string, e fs.DirEntry, _ error) error {
				name, _ := filepath.Rel(d.root, p)
				if to, err := os.Readlink(p); err == nil {
					tree = append(tree, name+"->"+to)
				} else if e.IsDir() && name != "." {
					tree = append(tree, name+"/")
				} else if b, err := os.ReadFile(p); err == nil {
					tree = append(tree, name+"="+string(b))
				}
				return nil
			})
			if got := strings.Join(tree, " "); got != tc.want {
				t.Errorf("there is %q, want %q", got, tc.want)
			}
			// What the next commit takes for head's.
			mu.Lock()
			defer mu.Unlock()
			if st, err := os.Lstat(x); err == nil {
				e := &volimg.Entry{Path: "x", Type: volimg.TypeFile, Size: uint64(st.Size()), Ino: swapStamp(t, x).Ino, MtimeNs: st.ModTime().UnixNano()}
				if st.IsDir() {
					e.Type = volimg.TypeDir
				} else if st.Mode()&fs.ModeSymlink != 0 {
					e.Type = volimg.TypeSymlink
				}
				a, ok := records["x"]
				if heads := tc.result[0] > 0; (ok && volAdoptMatches(e, a)) != heads {
					t.Errorf("recorded as head's: %v, want %v (%+v)", !heads, heads, a)
				}
			}
		})
	}
}

// turnGuest is a guest whose agent says swap to each file of a swap_files,
// and does it. before runs ahead of each step.
func turnGuest(t *testing.T, sbx string, native bool, before func(step string), swap func(f volSwapReq) string) {
	fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
		var r volGuestFileReq
		b, _ := json.Marshal(req)
		_ = json.Unmarshal(b, &r)
		out := volGuestFileResp{OK: true}
		switch r.Op {
		case "agent_info":
			caps := []string{vold.GuestCap, volGuestStageCap}
			if native {
				caps = append(caps, volGuestSwapCap)
			}
			_ = writeJSON(c, volGuestResp{OK: true, Caps: caps})
			return
		case "exec":
			switch {
			case len(r.Cmd) > 2 && r.Cmd[2] == volLinkScript:
				before("link")
			case len(r.Cmd) > 4 && r.Cmd[2] == volGuardScript:
				before(r.Cmd[4])
			}
			volGuestExec(req, c)
			return
		case "mkdir":
			before("mkdir")
			if err := os.MkdirAll(r.Path, 0o755); err != nil {
				out = volGuestFileResp{Error: err.Error()}
			}
		case "delete_path":
			if err := os.Remove(r.Path); err != nil {
				out = volGuestFileResp{Error: err.Error()}
			}
		case "stage_files", "replace_file":
			if r.Op == "replace_file" {
				r.Files = []volStageFileReq{{Path: r.Path, Size: r.Size}}
			}
			for _, f := range r.Files {
				b := make([]byte, f.Size)
				_, _ = io.ReadFull(c, b)
				said := ""
				if err := os.WriteFile(f.Path, b, 0o644); err != nil {
					said = err.Error()
				} else if f.MtimeNs != 0 {
					_ = os.Chtimes(f.Path, time.Unix(0, f.MtimeNs), time.Unix(0, f.MtimeNs))
				}
				out.Results = append(out.Results, said)
			}
		case "swap_files":
			before("swap")
			for _, f := range r.Swaps {
				said := swap(f)
				switch said {
				case "DEL":
					_ = os.Remove(f.Path)
				case "COPY":
					_ = os.Rename(f.Path, f.Path+" (conflict)")
					fallthrough
				case "OK":
					_ = os.Rename(f.Tmp, f.Path)
					said = "OK 7 " + said
				default:
					_ = os.Remove(f.Tmp)
				}
				out.Results = append(out.Results, said)
			}
		default:
			t.Errorf("asked %s", r.Op)
		}
		_ = writeJSON(c, out)
	})
}
