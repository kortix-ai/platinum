package volgw

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Every program that reads the copied template goes through Config.ImageTool,
// with the copy as its image, in the same order and with the same arguments as
// before. The last one fails here, which ends the build before any upload.
func TestMkRootfsRunsItsToolsThroughTheImageTool(t *testing.T) {
	src := filepath.Join(t.TempDir(), "rootfs.ext4")
	if err := os.WriteFile(src, []byte("template"), 0o600); err != nil {
		t.Fatal(err)
	}
	stop := errors.New("stop here")
	exit := func(code string) error { return exec.Command("sh", "-c", "exit "+code).Run() }
	run := func(answer map[string]error, head string) ([]string, error) {
		var calls []string
		g, err := New(Config{Store: volimg.NewMemStore(), ScratchDir: t.TempDir(),
			ImageTool: func(_ context.Context, image string, argv ...string) ([]byte, error) {
				if fi, err := os.Stat(image); err != nil || fi.Size() != 1<<30 {
					t.Errorf("%v: image %s is not the grown copy: %v", argv, image, err)
				}
				if image == src || argv[len(argv)-1] != image {
					t.Errorf("%v runs on %s", argv, image)
				}
				calls = append(calls, strings.Join(argv[:len(argv)-1], " "))
				if argv[0] == "dumpe2fs" {
					return []byte(head), answer[argv[0]]
				}
				return nil, answer[argv[0]]
			}})
		if err != nil {
			t.Fatal(err)
		}
		_, err = g.MkRootfs(context.Background(), MkRootfsReq{Key: "k", Source: src, SizeGiB: 1})
		return calls, err
	}
	const all = "e2fsck -fy|resize2fs|dumpe2fs -h|tune2fs -O has_journal"
	// e2fsck's exit 1 says it corrected something, which is no failure.
	calls, err := run(map[string]error{"e2fsck": exit("1"), "tune2fs": stop}, "Filesystem features: ext_attr extent")
	if got := strings.Join(calls, "|"); got != all || !errors.Is(err, stop) {
		t.Errorf("calls %q, error %v", got, err)
	}
	for tool, want := range map[string]string{"e2fsck": "e2fsck -fy", "resize2fs": "e2fsck -fy|resize2fs", "dumpe2fs": "e2fsck -fy|resize2fs|dumpe2fs -h"} {
		calls, err := run(map[string]error{tool: exit("4")}, "")
		if got := strings.Join(calls, "|"); got != want || err == nil {
			t.Errorf("%s fails: calls %q, error %v", tool, got, err)
		}
	}
	// One that has a journal keeps it.
	calls, _ = run(map[string]error{}, "Filesystem features: has_journal extent")
	if got := strings.Join(calls, "|"); got != strings.TrimSuffix(all, "|tune2fs -O has_journal") {
		t.Errorf("with a journal: calls %q", got)
	}
}

func TestMkRootfsNeedsAnImageTool(t *testing.T) {
	g, err := New(Config{Store: volimg.NewMemStore(), ScratchDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := g.MkRootfs(context.Background(), MkRootfsReq{Key: "k", Source: "/nowhere", SizeGiB: 1}); err == nil || !strings.Contains(err.Error(), "no image tool") {
		t.Fatalf("error %v", err)
	}
}
