package main

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// The volume gateway's image tool is the agent's own: same jail, same bounds.
func TestVolImageToolRunsAsAGuestFSTool(t *testing.T) {
	var got []guestFSTool
	guestFSRunHook = func(g guestFSTool) ([]byte, error) { got = append(got, g); return []byte("out"), nil }
	defer func() { guestFSRunHook = nil }()
	ctx, cancel := context.WithTimeout(context.Background(), time.Hour)
	defer cancel()
	out, err := volImageTool(ctx, "/data/x.img", "e2fsck", "-fy", "/data/x.img")
	if err != nil || string(out) != "out" || len(got) != 1 {
		t.Fatalf("out %q, error %v, %d runs", out, err, len(got))
	}
	g := got[0]
	if g.Image != "/data/x.img" || g.ReadOnly || strings.Join(g.Argv, " ") != "e2fsck -fy /data/x.img" || g.Timeout <= 59*time.Minute || g.Timeout > time.Hour {
		t.Errorf("ran %+v", g)
	}
	cancel()
	if _, err := volImageTool(ctx, "/data/x.img", "resize2fs", "/data/x.img"); !errors.Is(err, context.Canceled) || len(got) != 1 {
		t.Errorf("after the cancel: error %v, %d runs", err, len(got))
	}
	if !strings.Contains(srcOf(t, "vol_gateway.go"), "ImageTool:   volImageTool,") {
		t.Error("the gateway is not given the agent's image tool")
	}
}

// guestfs_jail.go is the one place that starts an e2fsprogs tool on an image.
func TestImageToolsAreOnlyStartedThroughGuestFS(t *testing.T) {
	bare := regexp.MustCompile(`exec\.Command(Context)?\(.*\b(e2fsck|fsck\.ext4|resize2fs|dumpe2fs|tune2fs|debugfs)\b`)
	n := 0
	for _, dir := range []string{".", "../../internal"} {
		err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
				return err
			}
			b, err := os.ReadFile(p)
			n++
			for i, line := range strings.Split(string(b), "\n") {
				if bare.MatchString(line) {
					t.Errorf("%s:%d starts an image tool outside guestFS: %s", p, i+1, strings.TrimSpace(line))
				}
			}
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if n < 100 {
		t.Fatalf("read only %d files", n)
	}
}
