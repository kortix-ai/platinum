package volimg

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var errTestDeadline = errors.New("merge ran past the control plane's 600s deadline")

// The context a helper runs under kills it when it ends. The call that finds
// it dead must say why: prod read a merge past its deadline as "volfs remove:
// helper gone: write |1: broken pipe", which named no cause and, by errno
// alone, passed for a network outage. Needs PT_VOLFS_TEST_HELPER and mke2fs.
func TestVolfsKilledByItsContextSaysWhy(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	img := filepath.Join(t.TempDir(), "img")
	if out, err := exec.Command(helper, "mkfs", "--size", "67108864", "--out", img).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	ctx, cancel := context.WithDeadlineCause(context.Background(), time.Now().Add(300*time.Millisecond), errTestDeadline)
	defer cancel()
	fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper, RW: true}, fileIO{f})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Kill()
	if _, err := fs.Create("a.json", Attrs{Mode: 0o644}, 0, nil); err != nil {
		t.Fatal(err)
	}
	<-ctx.Done()
	time.Sleep(100 * time.Millisecond) // the watcher's kill lands
	err = fs.Remove("a.json", false)
	if err == nil {
		t.Fatal("remove on a killed helper succeeded")
	}
	if !errors.Is(err, errTestDeadline) || strings.Contains(err.Error(), "helper gone") {
		t.Fatalf("remove after the deadline: %v, want the deadline named as the cause", err)
	}
}
