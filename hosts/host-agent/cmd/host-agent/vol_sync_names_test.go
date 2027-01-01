package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A line break in a folder's name, or a byte that is no text, does not keep the
// files in it from the guest, nor every other file.
func TestVolSyncFolderNamesOfAnyBytes(t *testing.T) {
	const sbx, mount = "sbx_names", "vm_names"
	for _, dir := range []string{"d\nr", "d\n1|2|3|4|r\n", "d|r", "d\xff\xfer"} {
		t.Run(fmt.Sprintf("%q", dir), func(t *testing.T) {
			d := newSwapDrive(t, sbx, mount)
			guest := string([]rune(dir)) // as it gets there (JSON)
			if err := os.Mkdir(filepath.Join(d.root, guest), 0o755); err != nil {
				t.Fatal(err)
			}
			folder := &volimg.Entry{Path: dir, Type: volimg.TypeDir, Mode: 0o40755, Vid: [16]byte{1}}
			d.base = d.commit("vc_base", folder)
			d.head = d.commit("vc_head", folder, d.with(dir+"/f", 2, []byte("new")), d.with("plain", 2, []byte("new")))
			swapGuest(t, sbx, func(files []volSwapReq) (lines []string) {
				for _, f := range files {
					if err := os.Rename(f.Tmp, f.Path); err != nil {
						t.Error(err)
					}
					lines = append(lines, fmt.Sprintf("OK %d", swapStamp(t, f.Path).CtimeNs))
				}
				return lines
			})
			r, msg := d.rig.run()
			for _, p := range []string{guest + "/f", "plain"} {
				if b, err := os.ReadFile(filepath.Join(d.root, p)); string(b) != "new" {
					t.Errorf("%q: %q, %v; the sync: %v %s", p, b, err, r, msg)
				}
			}
		})
	}
}

// So are the staged copies of a database: only those that are not there are not
// put in place.
func TestVolSQLiteStagedInFoldersOfAnyName(t *testing.T) {
	const sbx = "sbx_dbnames"
	volExecGuest(t, sbx, func(op string, _ map[string]json.RawMessage, _ net.Conn) { t.Errorf("asked %s", op) })
	g := volGuestFS{sandboxID: sbx, root: t.TempDir()}
	set := &volSQLiteSet{}
	for i, dir := range []string{"plain", "gone", "d\nr", "d\ngone", "d\xffr", "last"} {
		set.acts = append(set.acts, volSQLiteAct{path: dir + "/x.db", tmp: dir + "/x.tmp", vid: [16]byte{1}})
		at := filepath.Join(g.root, string([]rune(dir)))
		if err := os.Mkdir(at, 0o755); err != nil {
			t.Fatal(err)
		}
		if !strings.HasSuffix(dir, "gone") {
			if err := os.WriteFile(at+"/x.tmp", make([]byte, i+1), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	recs, err := g.statStaged(context.Background(), []*volSQLiteSet{set})
	if err != nil {
		t.Fatal(err)
	}
	for i, a := range set.acts {
		if size, _, _, ok := volParseStatLine(a.id); ok == strings.Contains(a.path, "gone") || ok && size != int64(i+1) {
			t.Errorf("%q: stat %q", a.path, a.id)
		} else if ok && (len(recs) == 0 || recs[0].Path != a.path || recs[0].Size != size) {
			t.Errorf("%q: records %+v", a.path, recs)
		} else if ok {
			recs = recs[1:]
		}
	}
}
