package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// fixtureStore writes the bucket layout under a directory, so the fixture is
// exactly what a local copy of P/vol/ looks like. Reads are the tool's own.
type fixtureStore struct{ *dirStore }

func (f fixtureStore) write(key string, b []byte) error {
	p := filepath.Join(f.root, filepath.FromSlash(key))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	return os.WriteFile(p, b, 0o644)
}

func (f fixtureStore) PutMeta(_ context.Context, kind volimg.Kind, org string, raw []byte) (string, bool, error) {
	sha := volimg.Sum(raw).String()
	return sha, true, f.write(volimg.ObjectKey(org, kind, sha), volimg.Encode(raw))
}

func (f fixtureStore) PutFile(_ context.Context, key string, body []byte) error {
	return f.write(key, body)
}

// commitImage writes one commit whose index holds paths (dirs for their
// parents), as a vold commit lays it out.
func commitImage(t *testing.T, root, org, vol, commit string, files map[string]uint64) {
	t.Helper()
	st := fixtureStore{&dirStore{root: root}}
	ctx := context.Background()
	dirs := map[string]bool{"": true}
	var ops []volimg.EntryOp
	for p, size := range files {
		ops = append(ops, volimg.EntryOp{Path: p, Entry: &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100600, Size: size, Nlink: 1}})
		for d := filepath.Dir(p); d != "." && !dirs[d]; d = filepath.Dir(d) {
			dirs[d] = true
			ops = append(ops, volimg.EntryOp{Path: d, Entry: &volimg.Entry{Path: d, Type: volimg.TypeDir, Mode: 0o40755, Nlink: 2}})
		}
	}
	x, err := volimg.WriteIndex(ctx, st, org, nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.PutFile(ctx, volimg.CommitDir(org, vol, commit)+"/index.bin", x.Raw); err != nil {
		t.Fatal(err)
	}
}

func TestAuditFindsPtEnvInAFixtureImage(t *testing.T) {
	root := t.TempDir()
	commitImage(t, root, "org_a", "vol_root1", "cmt_dirty", map[string]uint64{
		"etc/pt-env": 412, "etc/hostname": 9, "etc/pt-egress-ca.crt": 600, "home/dev/.bashrc": 10,
	})
	commitImage(t, root, "org_a", "vol_root1", "cmt_clean", map[string]uint64{"etc/hostname": 9, "etc/environment": 30})
	var out, errOut bytes.Buffer
	found, errs, err := audit(context.Background(), root, &out, &errOut)
	if err != nil || errs != 0 {
		t.Fatalf("audit: %v errs=%d %s", err, errs, errOut.String())
	}
	if found != 2 {
		t.Fatalf("found %d, want 2:\n%s", found, out.String())
	}
	var got []finding
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		var f finding
		if err := json.Unmarshal([]byte(line), &f); err != nil {
			t.Fatal(err)
		}
		got = append(got, f)
	}
	want := finding{Org: "org_a", Volume: "vol_root1", Commit: "cmt_dirty", Path: "/etc/pt-env", Kind: "env", Size: 412}
	if got[0] != want || got[1].Path != "/etc/pt-egress-ca.crt" || got[1].Kind != "ca" {
		t.Fatalf("findings %+v", got)
	}
}

func TestAuditFindsNothingInACleanImage(t *testing.T) {
	root := t.TempDir()
	commitImage(t, root, "org_b", "vol_root2", "cmt_1", map[string]uint64{"etc/hostname": 9, "etc/pt-envx": 1, "etc/pt-image-env": 50})
	var out, errOut bytes.Buffer
	found, errs, err := audit(context.Background(), root, &out, &errOut)
	if err != nil || errs != 0 || found != 0 || out.Len() != 0 {
		t.Fatalf("clean image: found=%d errs=%d err=%v out=%q", found, errs, err, out.String())
	}
}

// A commit whose index cannot be read is an error, not a clean result.
func TestAuditReportsAnUnreadableCommit(t *testing.T) {
	root := t.TempDir()
	commitImage(t, root, "org_c", "vol_3", "cmt_1", map[string]uint64{"etc/pt-env": 1})
	if err := os.WriteFile(filepath.Join(root, volimg.CommitDir("org_c", "vol_3", "cmt_1"), "index.bin"), []byte("truncated"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errOut bytes.Buffer
	found, errs, err := audit(context.Background(), root, &out, &errOut)
	if err != nil || errs != 1 || found != 0 || !strings.Contains(errOut.String(), `"commit":"cmt_1"`) {
		t.Fatalf("found=%d errs=%d err=%v errOut=%q", found, errs, err, errOut.String())
	}
}

func TestAuditStoreIsReadOnly(t *testing.T) {
	st := &dirStore{root: t.TempDir()}
	ctx := context.Background()
	if _, _, err := st.Put(ctx, "o", []byte("x")); err != errReadOnly {
		t.Fatal("Put wrote")
	}
	if _, _, err := st.PutMeta(ctx, volimg.KindIdx, "o", []byte("x")); err != errReadOnly {
		t.Fatal("PutMeta wrote")
	}
	if err := st.PutFile(ctx, "k", nil); err != errReadOnly {
		t.Fatal("PutFile wrote")
	}
	if err := st.Claim(ctx, "o", "s"); err != errReadOnly {
		t.Fatal("Claim wrote")
	}
	if entries, _ := os.ReadDir(st.root); len(entries) != 0 {
		t.Fatal("the store created files")
	}
}

// fileImage serves the helper from a plain image file.
type fileImage struct{ f *os.File }

func (x fileImage) ReadAt(p []byte, off int64) (int, error)  { return x.f.ReadAt(p, off) }
func (x fileImage) WriteAt(p []byte, off int64) (int, error) { return x.f.WriteAt(p, off) }
func (x fileImage) Size() int64 {
	st, err := x.f.Stat()
	if err != nil {
		return 0
	}
	return st.Size()
}

// End to end on a real ext4 root: the index a commit builds from the image
// (pt-volfs + FullIndex, the path vold takes) is what the audit reads. Needs a
// built pt-volfs (cmd/pt-volfs/build.sh): PT_VOLFS_TEST_HELPER=<path>.
func TestAuditOnARealExt4Commit(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	ctx := context.Background()
	root := t.TempDir()
	for _, c := range []struct {
		commit string
		ptEnv  bool
	}{{"cmt_written_by_debugfs", true}, {"cmt_run_env", false}} {
		img := filepath.Join(t.TempDir(), "img")
		if out, err := exec.Command(helper, "mkfs", "--size", "67108864", "--out", img).CombinedOutput(); err != nil {
			t.Fatalf("mkfs: %v %s", err, out)
		}
		f, err := os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper, RW: true}, fileImage{f})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fs.Mkdir("etc", volimg.Attrs{Mode: 0o755}); err != nil {
			t.Fatal(err)
		}
		names := []string{"etc/hostname", "etc/pt-image-env"}
		if c.ptEnv {
			names = append(names, "etc/pt-env")
		}
		for _, p := range names {
			if _, err := fs.Create(p, volimg.Attrs{Mode: 0o644}, 0, nil); err != nil {
				t.Fatalf("create %s: %v", p, err)
			}
		}
		if err := fs.Flush(); err != nil {
			t.Fatal(err)
		}
		ops, err := volimg.FullIndex(context.Background(), fs, [16]byte{1})
		if err != nil {
			t.Fatal(err)
		}
		_ = fs.Close()
		f.Close()
		st := fixtureStore{&dirStore{root: root}}
		x, err := volimg.WriteIndex(ctx, st, "org_e2e", nil, ops)
		if err != nil {
			t.Fatal(err)
		}
		if err := st.PutFile(ctx, volimg.CommitDir("org_e2e", "vol_root", c.commit)+"/index.bin", x.Raw); err != nil {
			t.Fatal(err)
		}
	}
	var out, errOut bytes.Buffer
	found, errs, err := audit(ctx, root, &out, &errOut)
	if err != nil || errs != 0 || found != 1 || !strings.Contains(out.String(), `"commit":"cmt_written_by_debugfs","path":"/etc/pt-env"`) {
		t.Fatalf("found=%d errs=%d err=%v out=%s errOut=%s", found, errs, err, out.String(), errOut.String())
	}
}

// The live CA install also left copies in the distro trust stores and a login
// profile; those are findings too, and an image's own CA files are not.
func TestAuditFindsTheLiveInstallCopies(t *testing.T) {
	root := t.TempDir()
	commitImage(t, root, "org_d", "vol_4", "cmt_1", map[string]uint64{
		"usr/local/share/ca-certificates/pt-egress.crt": 600,
		"etc/pki/ca-trust/source/anchors/pt-egress.crt": 600,
		"etc/profile.d/pt-egress-ca.sh":                 200,
		"usr/local/share/ca-certificates/corp.crt":      600,
	})
	var out, errOut bytes.Buffer
	found, errs, err := audit(context.Background(), root, &out, &errOut)
	if err != nil || errs != 0 || found != 3 {
		t.Fatalf("found=%d errs=%d err=%v out=%s", found, errs, err, out.String())
	}
	if strings.Contains(out.String(), "corp.crt") {
		t.Fatal("an image's own CA reported")
	}
}
