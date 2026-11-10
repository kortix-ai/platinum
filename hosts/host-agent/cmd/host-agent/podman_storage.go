package main

import (
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

// podman keeps two large things on disk during a template build, and out of the
// box BOTH land on the ~98 GB OS root instead of the multi-TB data volume:
//
//   - graphroot, the image and layer store (default /var/lib/containers/storage)
//   - the staging dir it copies a whole committed layer through before adding it
//     to the store (image_copy_tmp_dir, default /var/tmp)
//
// A single RUN step that installs a browser and a node_modules tree commits a
// layer of many GB, and it passes through both on the way in. PROD 2026-09-26:
// two Kortix CI template builds failed within six minutes with
//
//	adding layer with blob "sha256:…": processing tar file(write
//	/root/.cache/ms-playwright/…: no space left on device)
//	storing blob to file "/var/tmp/container_images_storage…/1": … no space left on device
//
// and node-2-replacement's root filled outright (rsyslog could not write). Four
// of five prod hosts still had podman's defaults; only the one that had been
// fixed by hand in July kept its store on the data volume. #608 made the layer-
// cache guard measure the right disk, but nothing ever moved the store.
//
// So the agent asserts both at startup, the same way registries.go asserts the
// short-name drop-in: the installer writes them too, but a host provisioned
// before that would otherwise stay drifted forever.
var (
	podmanStorageConf  = "/etc/containers/storage.conf"
	podmanTmpDirDropIn = "/etc/containers/containers.conf.d/00-platinum-tmpdir.conf"
)

func podmanGraphRootPath() string { return filepath.Join(dataRoot, "podman-storage") }
func podmanTmpDirPath() string    { return filepath.Join(dataRoot, "podman-tmp") }

func podmanStorageConfBody() string {
	return `# Managed by platinum host-agent. podman's default graphroot is on the OS root
# disk, which a large template build fills. Keep the image store on the data volume.
[storage]
driver = "overlay"
graphroot = "` + podmanGraphRootPath() + `"
runroot = "/run/containers/storage"
`
}

func podmanTmpDirDropInBody() string {
	return `# Managed by platinum host-agent. podman stages every committed layer through
# image_copy_tmp_dir (default /var/tmp, on the OS root disk); stage it on the data volume.
[engine]
image_copy_tmp_dir = "` + podmanTmpDirPath() + `"
`
}

var graphrootLine = regexp.MustCompile(`(?m)^\s*graphroot\s*=\s*"([^"]*)"`)

// ensurePodmanStorage points podman's image store and layer staging dir at the
// data volume. Call it at startup, after orphaned builds are reaped and before
// any new build: the config is only read when a podman process starts, so an
// in-flight build keeps the store it opened.
//
// storage.conf is written only when it is absent. An operator's existing file
// is never replaced; one whose graphroot is outside the data root is logged.
// The staging drop-in is ours and is rewritten whenever it differs.
//
// Switching graphroot leaves the old store's images behind on the root disk.
// The new store starts empty, so the first build on each host re-pulls its base
// image; the old directory is reclaimed by hand.
func ensurePodmanStorage() {
	if st, err := os.Stat(dataRoot); err != nil || !st.IsDir() {
		log.Printf("[host-agent] podman storage: data root %s unavailable (%v); leaving podman defaults", dataRoot, err)
		return
	}

	if b, err := os.ReadFile(podmanStorageConf); err == nil {
		if m := graphrootLine.FindSubmatch(b); m != nil && !strings.HasPrefix(string(m[1]), dataRoot+"/") {
			log.Printf("[host-agent] podman storage: WARNING %s sets graphroot=%s, outside %s; large template builds can fill that disk", podmanStorageConf, m[1], dataRoot)
		}
	} else if os.IsNotExist(err) {
		if err := os.MkdirAll(podmanGraphRootPath(), 0o700); err != nil {
			log.Printf("[host-agent] podman storage: mkdir %s: %v; leaving podman defaults", podmanGraphRootPath(), err)
		} else if writeRootFile(podmanStorageConf, podmanStorageConfBody()) {
			log.Printf("[host-agent] wrote %s: podman image store is now %s", podmanStorageConf, podmanGraphRootPath())
		}
	}

	// Before the drop-in check: a data volume re-created under an unchanged
	// drop-in loses the dir, and podman's image_copy_tmp_dir stat fails every build.
	if err := os.MkdirAll(podmanTmpDirPath(), 0o700); err != nil {
		log.Printf("[host-agent] podman storage: mkdir %s: %v; layers still stage in /var/tmp", podmanTmpDirPath(), err)
		return
	}
	if b, err := os.ReadFile(podmanTmpDirDropIn); err == nil && string(b) == podmanTmpDirDropInBody() {
		return
	}
	if writeRootFile(podmanTmpDirDropIn, podmanTmpDirDropInBody()) {
		log.Printf("[host-agent] wrote %s: podman stages layers in %s", podmanTmpDirDropIn, podmanTmpDirPath())
	}
}

// writeRootFile writes a root-owned config file, retrying via sudo when the
// agent is not root. Reports whether the file was written.
func writeRootFile(path, body string) bool {
	err := os.MkdirAll(filepath.Dir(path), 0o755)
	if err == nil {
		err = os.WriteFile(path, []byte(body), 0o644)
	}
	if err == nil {
		return true
	}
	cmd := exec.Command("sudo", "sh", "-c", `mkdir -p "$(dirname "$1")" && tee "$1"`, "sh", path)
	cmd.Stdin = strings.NewReader(body)
	cmd.Stdout = io.Discard
	if serr := cmd.Run(); serr != nil {
		log.Printf("[host-agent] podman storage: write %s failed (%v; sudo: %v)", path, err, serr)
		return false
	}
	return true
}
