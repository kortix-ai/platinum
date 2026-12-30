package main

// A build with a store of its own.
//
// A git, context or image build whose command says "store": "own" gets a filesystem that is
// only its own, and that goes with it. In it are its image store and cache folders,
// its work dir and the scratch of the image export:
//
//   - it is the file <data>/build-stores/<name>.img, mounted at /run/pt-store/<name>.
//     Every podman command of the build, the export in template-from-docker.sh
//     included, goes through pt-builder-podman.sh --store <name>, which points podman
//     at it and runs in the build's own cgroup leaf, of that name
//     (rootlessBuildCgroup).
//   - it has ownStoreBytes, all taken from the data disk before the build starts. A
//     build that needs more gets "no space left" from the kernel, and what running
//     builds and leftovers hold is used space for everybody. A build is refused when
//     its store and its template would fill the disk to where hosts reclaim space
//     (takeRoom).
//   - what is in the leaf is killed, and the store removed once the leaf and the
//     mount are, when the build ends, however it ends (buildStore.end). An agent that
//     dies first leaves the file, and the next one finds the rest by it
//     (sweepBuildStores).
//
// Such a build starts cold: it pulls its base image and runs every step.

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

const (
	ownStore = "own"
	// ownStoreWireVersion is metadata.ownStoreV: this agent gives a git, a context or
	// an image build a store of its own when asked, or refuses the build.
	ownStoreWireVersion = 1
)

// ownStoreFence starts the Dockerfile path of a command that asks for a store of
// its own; the path the build means follows it, or nothing. An agent that does not
// know "store" skips the field and would build in the shared store, but it refuses
// this path: it is outside the source from any subdir, as railpackFence is, which
// may itself be what follows. In front of an image's name it makes one that podman
// takes for no image. A build from a spec carries neither, so it cannot ask.
var ownStoreFence = strings.Repeat("../", 101) + "this-host-agent-cannot-give-a-build-its-own-store/"

// noRegistryLogin is what an agent says of an image that needs a login, when it cannot
// pull with one. The control plane knows the words and gives the build to another host
// (apps/api buildRetry.ts hostRefusal).
const noRegistryLogin = "this host cannot pull an image with a login"

// ownStoreConf is what ensure-build-rootless.sh writes for it, and what
// pt-builder-podman.sh --store refuses to go without.
var ownStoreConf = "/etc/pt-builder/own-store.conf"

// ownStoreCapability is ownStoreWireVersion on a host set up for it, else 0.
func ownStoreCapability() int {
	if buildInVM() {
		return ownStoreWireVersion // when it can build at all (vmBuildV)
	}
	if !buildRootless() || !useBuildSlice() {
		return 0
	}
	if _, err := os.Stat(ownStoreConf); err != nil {
		return 0
	}
	return ownStoreWireVersion
}

// buildStore is one build's own store. nil is the shared one, and the methods take it.
type buildStore struct{ name string }

// buildStores has the name of every store a build of this agent uses, and the bytes its
// template may take.
var buildStores sync.Map

// startBuildStore reads what a command says of its store: the build's own, or nil
// for the shared one, and the Dockerfile path or image without the fence. The build ends it.
func startBuildStore(store, dockerfile string, railpack *railpackBuild) (*buildStore, string, error) {
	if store == "" {
		return nil, dockerfile, nil
	}
	if store != ownStore {
		return nil, "", fmt.Errorf("this host agent does not know the store %q", store)
	}
	path, fenced := strings.CutPrefix(dockerfile, ownStoreFence)
	if buildInVM() { // where every build's store is its own
		return nil, path, nil
	}
	if !fenced { // an older agent would have built it in the shared store
		return nil, "", errors.New("a build with a store of its own must name its Dockerfile or image behind the fence older agents refuse")
	}
	if ownStoreCapability() == 0 {
		return nil, "", fmt.Errorf("this host cannot give a build a store of its own: it needs %s=1, the build slice and %s", buildRootlessEnv, ownStoreConf)
	}
	leaf := rootlessBuildCgroup()
	if railpack != nil {
		leaf = railpack.leaf
	}
	s := &buildStore{filepath.Base(leaf)}
	buildStores.Store(s.name, int64(0)) // before its directory is there: see sweepBuildStores
	return s, path, nil
}

// refuseOwnStore is for the commands that cannot have one.
func refuseOwnStore(store string) error {
	if store == "" {
		return nil
	}
	return fmt.Errorf("only a git, a context or an image build can have a store of its own (store %q)", store)
}

// args is what pt-builder-podman.sh and template-from-docker.sh get for it. Both run
// podman in the store's leaf.
func (s *buildStore) args() []string {
	if s == nil {
		return nil
	}
	return []string{"--store", s.name}
}

func buildStoreLeaf(name string) string {
	return filepath.Join(buildCgroupRoot, l2iso.BuildSlice, name)
}

// buildStoreMounts is root's, so nothing in it can be swapped under root, and short:
// podman takes a runroot of 50 characters at most. pt-builder-podman.sh and
// template-from-docker.sh name it too.
var buildStoreMounts = "/run/pt-store"

func buildStoreMount(name string) string { return filepath.Join(buildStoreMounts, name) }

func buildStoresDir() string { return filepath.Join(dataRoot, "build-stores") }

func buildStoreFile(name string) string { return filepath.Join(buildStoresDir(), name+".img") }

// ownStoreBytes is the disk one build gets. An image is in it up to about four times
// (its layers, one being written, the exported tar and the tree it is unpacked to), and
// a Railpack build adds some 3 GiB, so the 14 GiB that a template of the default size
// cap holds fit.
var ownStoreBytes int64 = 64 << 30

// ownStoreRoom makes the check of the free space and taking it one step.
var ownStoreRoom sync.Mutex

// make gives the build its store, on a host that has room for a template of maxSizeMb
// (0: no cap) too. end removes it, also when this fails.
func (s *buildStore) make(maxSizeMb int) error {
	if s == nil {
		return nil
	}
	img, dir := buildStoreFile(s.name), buildStoreMount(s.name)
	if err := os.MkdirAll(buildStoresDir(), 0o700); err != nil {
		return err
	}
	// Long before anything is mounted there: pt-builder-podman.sh looks for it.
	if err := os.MkdirAll(buildStoreMounts, 0o711); err != nil {
		return err
	}
	if err := s.takeRoom(img, maxSizeMb); err != nil {
		return err
	}
	if err := storeTool("mkfs.ext4", "-q", "-F", "-m", "0", "-O", "^has_journal", "-E", "nodiscard,lazy_itable_init=1", img); err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o711); err != nil {
		return err
	}
	return storeTool("mount", "-o", "loop,noatime,noinit_itable", img, dir)
}

// ownStoreKeep is the free space such a build must leave. The disk is then under
// diskPressureHighWaterPct, from which the host drops caches and archives stopped
// sandboxes, and far from the reserve of running guests (disk_reserve.go).
func ownStoreKeep(total int64) int64 { return total * (100 - diskPressureHighWaterPct) / 100 }

// templateBytes is the most a build's template takes: its cap, or what
// template-from-docker.sh makes of an image that is in the store twice.
func templateBytes(maxSizeMb int) int64 {
	most := ownStoreBytes/2*14/10 + 256<<20
	if maxSizeMb > 0 {
		most = min64(most, int64(maxSizeMb)<<20)
	}
	return most
}

func (s *buildStore) takeRoom(img string, maxSizeMb int) error {
	ownStoreRoom.Lock()
	defer ownStoreRoom.Unlock()
	avail, total, ok := dataDiskStatfs()
	if !ok {
		return errors.New("the free space of the data disk is not known: no build can have a store of its own")
	}
	if _, loop := sysDiskProbe.backing(dataRoot); loop {
		// The disk under a data dir that is itself a file sees only what was written.
		others, _ := filepath.Glob(buildStoreFile("*"))
		avail -= int64(len(others)) * ownStoreBytes
	}
	template, need := templateBytes(maxSizeMb), ownStoreBytes
	buildStores.Range(func(_, others any) bool { // not written yet, for all we know
		need += others.(int64)
		return true
	})
	if keep := ownStoreKeep(total); avail-need-template <= keep {
		return fmt.Errorf("no room on this host for a build with a store of its own: it and its template take up to %d GiB, and of the %d GiB free, %d GiB are kept and up to %d GiB are for the templates of other builds",
			(ownStoreBytes+template)>>30, avail>>30, keep>>30, (need-ownStoreBytes)>>30)
	}
	buildStores.Store(s.name, template)
	return storeTool("fallocate", "-l", fmt.Sprint(ownStoreBytes), img)
}

func storeTool(argv ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if out, err := exec.CommandContext(ctx, argv[0], argv[1:]...).CombinedOutput(); err != nil {
		return fmt.Errorf("build store: %s: %w: %s", argv[0], err, strings.TrimSpace(string(out)))
	}
	return nil
}

// workDir makes the build's work dir, in the store when it has one.
func (s *buildStore) workDir(pattern string) (string, error) {
	if s == nil {
		return buildWorkDir(pattern)
	}
	return os.MkdirTemp(buildStoreMount(s.name), pattern)
}

// explain names the limit a build ran into. All it writes until the template itself is
// in its store.
func (s *buildStore) explain(err error, logs string) error {
	if s == nil || err == nil {
		return err
	}
	return buildDiskFull(err, logs, ownStoreBytes)
}

// buildDiskFull is err, with the size of the build's own disk if it was that which was
// full.
func buildDiskFull(err error, logs string, size int64) error {
	said := strings.ToLower(logs + err.Error())
	if !slices.ContainsFunc([]string{
		"no space left on device",
		"to file: io: read/write on closed pipe", // all podman says of a layer that does not fit
		"insufficient build-disk space",          // template-from-docker.sh, before it unpacks
	}, func(full string) bool { return strings.Contains(said, full) }) {
		return err
	}
	return fmt.Errorf("the build ran out of disk space, of which it can use %d GiB: %w", size>>30, err)
}

// end removes the store. One it cannot remove is left to sweepBuildStores.
func (s *buildStore) end() {
	if s == nil {
		return
	}
	if err := removeBuildStore(s.name); err != nil {
		log.Printf("[host-agent] build store %s: %v (tried again every 5 min)", s.name, err)
	}
	buildStores.Delete(s.name)
}

// removeBuildStore ends what runs in the store's cgroup leaf and removes the leaf, the
// mount and the file, in that order. Each step is refused while something still uses
// the store, and then the file stays, by which a sweep finds the rest.
func removeBuildStore(name string) error {
	leaf, dir, img := buildStoreLeaf(name), buildStoreMount(name), buildStoreFile(name)
	if err := killBuildLeaf(leaf); err != nil {
		return err
	}
	if err := removeLeaf(leaf); err != nil {
		return err
	}
	if err := unmountStore(dir, img); err != nil {
		return err
	}
	if err := os.Remove(dir); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := os.Remove(img); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// removeLeaf removes a cgroup and those in it, which the kernel allows only when no
// process is in them.
func removeLeaf(leaf string) error {
	var dirs []string
	err := filepath.WalkDir(leaf, func(p string, e fs.DirEntry, err error) error {
		if err == nil && e.IsDir() {
			dirs = append(dirs, p)
		}
		return err
	})
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	for _, d := range slices.Backward(dirs) {
		if err := rmdirCgroup(d); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("remove cgroup: %w", err)
		}
	}
	return nil
}

// rmdirCgroup is os.Remove, a seam for tests: elsewhere a directory has to be empty.
var rmdirCgroup = os.Remove

// storeBusyWait is how long a killed build's last processes get to let go of its store.
var storeBusyWait = 10 * time.Second

// unmountStore returns nil once nothing has the store's file open: a copy of the mount
// in another mount namespace keeps its loop device, and with it the disk space.
func unmountStore(dir, img string) error {
	for end := time.Now().Add(storeBusyWait); ; time.Sleep(100 * time.Millisecond) {
		err := unmountOnce(dir, img)
		if err == nil || time.Now().After(end) {
			return err
		}
	}
}

func unmountOnce(dir, img string) error {
	targets, err := mountTargetsUnder(selfMountInfo, dir)
	if err != nil {
		return fmt.Errorf("read mount table: %w", err)
	}
	for _, t := range targets {
		if t == dir {
			err = storeTool("umount", t)
		} else { // a killed export's /proc and /dev in the tree it unpacked
			err = storeTool("umount", "-l", t)
		}
		if err != nil {
			return err
		}
	}
	loops, _ := filepath.Glob("/sys/block/loop*/loop/backing_file")
	for _, l := range loops {
		if b, err := os.ReadFile(l); err == nil && strings.TrimSpace(string(b)) == img {
			return fmt.Errorf("%s is still in use by %s", img, strings.Split(l, "/")[3])
		}
	}
	return nil
}

// buildStoreName is the name of a rootlessBuildCgroup leaf.
var buildStoreName = regexp.MustCompile(`^r-[0-9]+-[0-9]+$`)

// sweepBuildStores removes the stores of builds that died with an earlier agent,
// and those that could not be removed when their build ended. A build's store is in
// buildStores before it is on disk, so one listed here and not there has no build.
func sweepBuildStores() int {
	entries, err := os.ReadDir(buildStoresDir())
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[build-gc] build stores: %v", err)
		}
		return 0
	}
	n := 0
	for _, e := range entries {
		name, isStore := strings.CutSuffix(e.Name(), ".img")
		if _, live := buildStores.Load(name); live || !isStore || !buildStoreName.MatchString(name) {
			continue
		}
		if err := removeBuildStore(name); err != nil {
			log.Printf("[build-gc] build store %s: %v", name, err)
			continue
		}
		n++
	}
	if n > 0 {
		log.Printf("[build-gc] removed %d store(s) of builds that are gone", n)
	}
	return n
}
