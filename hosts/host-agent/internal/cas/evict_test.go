package cas

import (
	"fmt"
	"github.com/minio/minio-go/v7"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestEvictDirDefersDuringMaterializePublication(t *testing.T) {
	r := newRig(t, "tpl-evict-race")
	r.rootfs = filepath.Join(r.dir, "templates", "org__template", "rootfs.ext4")
	r.sidecar = r.rootfs + ".manifest-etag"
	r.publish(generation(0x51, genSize))
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	r.fake.beforeGet = func(key string, _ int) {
		if strings.Contains(key, "/chunks/") {
			once.Do(func() { close(entered); <-release })
		}
	}
	done := make(chan error, 1)
	go func() { done <- r.materialize(genSize) }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("materializer never reached chunk GET")
	}
	removed, err := r.m.EvictDir(filepath.Dir(r.rootfs), filepath.Join(r.dir, "trash"))
	close(release)
	matErr := <-done
	if err != nil || removed {
		t.Fatalf("evicted active writer: removed=%v err=%v (materialize: %v)", removed, err, matErr)
	}
	if matErr != nil {
		t.Fatal(matErr)
	}
	r.assertRootfs(generation(0x51, genSize), "published after deferred eviction")
	removed, err = r.m.EvictDir(filepath.Dir(r.rootfs), filepath.Join(r.dir, "trash"))
	if err != nil || !removed {
		t.Fatalf("idle eviction: %v %v", removed, err)
	}
	if _, err := os.Stat(filepath.Dir(r.rootfs)); !os.IsNotExist(err) {
		t.Fatalf("directory survived: %v", err)
	}
	if err := r.materialize(genSize); err != nil {
		t.Fatal(err)
	}
	r.assertRootfs(generation(0x51, genSize), "rematerialized after eviction")
}

func TestEvictDirAcrossFilesystemsUnlinksBesideItself(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "templates", "org__template")
	trash := filepath.Join(root, "trash")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "rootfs.ext4"), []byte("synthetic"), 0644); err != nil {
		t.Fatal(err)
	}
	defer func(old func(string, string) error) { rename = old }(rename)
	rename = func(from, to string) error {
		if strings.HasPrefix(to, trash+string(filepath.Separator)) {
			return &os.LinkError{Op: "rename", Old: from, New: to, Err: syscall.EXDEV}
		}
		return os.Rename(from, to)
	}
	m := NewMaterializer(nil, "", "")
	removed, err := m.EvictDir(dir, trash)
	if err != nil || !removed {
		t.Fatalf("removed=%v err=%v", removed, err)
	}
	left, err := os.ReadDir(filepath.Dir(dir))
	if err != nil || len(left) != 0 {
		t.Fatalf("templates/ still holds %v (%v)", left, err)
	}
	if removed, err := m.EvictDir(dir, trash); err != nil || !removed {
		t.Fatalf("missing dir: removed=%v err=%v", removed, err)
	}
}

func TestEvictDirContainsOnlyItsOwnWriters(t *testing.T) {
	for _, relative := range []string{"rootfs.ext4", "nested/rootfs.ext4", "../template-other/rootfs.ext4"} {
		t.Run(relative, func(t *testing.T) {
			r := newRig(t, "tpl-boundaries")
			dir := filepath.Join(r.dir, "template")
			if err := os.MkdirAll(dir, 0755); err != nil {
				t.Fatal(err)
			}
			r.m.inflight[filepath.Join(dir, relative)] = &materializeJob{}
			removed, err := r.m.EvictDir(dir, filepath.Join(r.dir, "trash"))
			want := strings.HasPrefix(relative, "../")
			if err != nil || removed != want {
				t.Fatalf("removed=%v want=%v err=%v", removed, want, err)
			}
		})
	}
}

func TestEvictDuringFreshnessHEAD(t *testing.T) {
	for _, probe := range []bool{false, true} {
		t.Run(fmt.Sprint(probe), func(t *testing.T) {
			r := newRig(t, "tpl-head-evict")
			// Keep the fake chunk cache outside the directory being removed.
			dir := filepath.Join(r.dir, "template")
			r.rootfs = filepath.Join(dir, "rootfs.ext4")
			r.sidecar = r.rootfs + ".manifest-etag"
			if err := os.MkdirAll(dir, 0755); err != nil {
				t.Fatal(err)
			}
			content := generation(0x61, genSize)
			r.publish(content)
			r.seedCache(content, "etag-current")
			entered, release := make(chan struct{}), make(chan struct{})
			r.stub.fn = func(n int) (minio.ObjectInfo, error) {
				if n == 1 {
					close(entered)
					<-release
				}
				return minio.ObjectInfo{ETag: "etag-current"}, nil
			}
			done := make(chan error, 1)
			go func() {
				if probe {
					if r.fresh(genSize) {
						done <- fmt.Errorf("Fresh accepted an evicted inode")
					} else {
						done <- nil
					}
				} else {
					done <- r.materialize(genSize)
				}
			}()
			<-entered
			removed, err := r.m.EvictDir(dir, filepath.Join(r.dir, "trash"))
			close(release)
			if err != nil || !removed {
				t.Fatalf("evict: %v %v", removed, err)
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if !probe {
				r.assertRootfs(content, "reconstructed after HEAD race")
			}
		})
	}
}
