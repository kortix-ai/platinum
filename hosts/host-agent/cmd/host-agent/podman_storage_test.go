package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The agent rewrites podman config on every prod host at startup. It must move
// a drifted host's store onto the data volume, and it must never replace a
// storage.conf an operator already wrote.
func TestEnsurePodmanStorage(t *testing.T) {
	etc := t.TempDir()
	prevRoot, prevConf, prevDropIn := dataRoot, podmanStorageConf, podmanTmpDirDropIn
	defer func() { dataRoot, podmanStorageConf, podmanTmpDirDropIn = prevRoot, prevConf, prevDropIn }()
	dataRoot = t.TempDir()
	podmanStorageConf = filepath.Join(etc, "storage.conf")
	podmanTmpDirDropIn = filepath.Join(etc, "containers.conf.d", "00-platinum-tmpdir.conf")

	ensurePodmanStorage()
	conf, _ := os.ReadFile(podmanStorageConf)
	if !strings.Contains(string(conf), `graphroot = "`+filepath.Join(dataRoot, "podman-storage")+`"`) {
		t.Fatalf("fresh host: graphroot not on the data root:\n%s", conf)
	}
	dropIn, _ := os.ReadFile(podmanTmpDirDropIn)
	if !strings.Contains(string(dropIn), `image_copy_tmp_dir = "`+filepath.Join(dataRoot, "podman-tmp")+`"`) {
		t.Fatalf("fresh host: layer staging not on the data root:\n%s", dropIn)
	}
	for _, d := range []string{"podman-storage", "podman-tmp"} {
		if st, err := os.Stat(filepath.Join(dataRoot, d)); err != nil || !st.IsDir() {
			t.Fatalf("%s not created: %v", d, err)
		}
	}

	operator := "[storage]\ndriver = \"overlay\"\ngraphroot = \"/srv/containers\"\n"
	os.WriteFile(podmanStorageConf, []byte(operator), 0o644)
	os.WriteFile(podmanTmpDirDropIn, []byte("stale"), 0o644)
	ensurePodmanStorage()
	if conf, _ := os.ReadFile(podmanStorageConf); string(conf) != operator {
		t.Fatalf("existing storage.conf was replaced:\n%s", conf)
	}
	if dropIn, _ := os.ReadFile(podmanTmpDirDropIn); string(dropIn) != podmanTmpDirDropInBody() {
		t.Fatalf("stale staging drop-in was not rewritten:\n%s", dropIn)
	}

	// A re-created data volume under an unchanged drop-in: the dir comes back.
	if err := os.RemoveAll(podmanTmpDirPath()); err != nil {
		t.Fatal(err)
	}
	ensurePodmanStorage()
	if st, err := os.Stat(podmanTmpDirPath()); err != nil || !st.IsDir() {
		t.Fatalf("podman-tmp not recreated: %v", err)
	}
}
