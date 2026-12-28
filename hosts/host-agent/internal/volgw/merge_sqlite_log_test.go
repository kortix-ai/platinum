package volgw

import (
	"fmt"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A database that is itself named like another's -wal, and its own -wal, stay
// together where head has another file with the name of the second.
func TestDriveDatabaseNamedLikeALogStaysWhole(t *testing.T) {
	db := append([]byte("SQLite format 3\x00"), benchBytes(1, 100)...)
	log := append([]byte("\x37\x7f\x06\x82"), benchBytes(2, 100)...)
	for _, headNewer := range []bool{false, true} {
		t.Run(fmt.Sprintf("head_newer=%v", headNewer), func(t *testing.T) {
			r := newMergeRig(t, 0)
			write := func(fs *volimg.Volfs, img *volimg.Layered, p string, data []byte, mtime int64) {
				_, err := volimg.WriteFile(fs, img, p, volimg.Attrs{Mode: 0o644, MtimeNs: mtime * 1e9}, &volimg.BytesFile{Data: data}, nil)
				r.must(err)
			}
			base := r.genesis(64<<20, func(fs *volimg.Volfs, _ *volimg.Layered) {
				_, err := fs.Mkdir("a", volimg.Attrs{Mode: 0o755})
				r.must(err)
			})
			heads := int64(1_700_000_000)
			if headNewer {
				heads = 4_000_000_000 // counts as written when it was saved
			}
			other := r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
				write(fs, img, "a/x-wal-wal", benchBytes(3, 100), heads)
			})
			both := r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
				write(fs, img, "a/x-wal", db, 1_700_000_100)
				write(fs, img, "a/x-wal-wal", log, 1_700_000_100)
			})
			jobs := []MergeJob{driveJob("other", "m1", other, base, false), driveJob("both", "m2", both, base, false)}
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			r.must(err)
			out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: base, NewCommitID: r.commitID(), Jobs: jobs})
			r.must(err)
			whole, tree := false, headTree(r, out)
			for _, l := range strings.Split(tree, "\n") {
				p, _, _ := strings.Cut(l, " t=")
				whole = whole || strings.HasSuffix(l, sumOf(db)) && strings.HasSuffix(lineOf(tree, p+"-wal"), sumOf(log))
			}
			if !whole || !strings.Contains(tree, sumOf(benchBytes(3, 100))) {
				t.Errorf("want the database with its -wal, and head's file, have:\n%s", tree)
			}
		})
	}
}
