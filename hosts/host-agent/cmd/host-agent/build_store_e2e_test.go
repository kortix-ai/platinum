package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"
)

// The real thing, from a repository to rootfs.ext4 and nothing else. Needs what
// TestRailpackE2E does (the egress guard only for the Railpack build):
//
//	PT_STORE_E2E=1 PT_BUILD_ROOTLESS=1 go test ./cmd/host-agent -run TestOwnStoreE2E -v
func TestOwnStoreE2E(t *testing.T) {
	if os.Getenv("PT_STORE_E2E") != "1" {
		t.Skip("needs a build host: PT_STORE_E2E=1 (see the comment)")
	}
	useBuildSliceV.Store(true)
	oldHome, oldMounts, oldConf, oldBytes, oldWork := rootlessHome, buildStoreMounts, ownStoreConf, ownStoreBytes, rootlessWorkRoot // the first three nowhere, by TestMain
	rootlessHome, buildStoreMounts, ownStoreConf, ownStoreBytes = "/var/lib/pt-builder", "/run/pt-store", "/etc/pt-builder/own-store.conf", 5<<30
	t.Cleanup(func() {
		rootlessHome, buildStoreMounts, ownStoreConf, ownStoreBytes, rootlessWorkRoot = oldHome, oldMounts, oldConf, oldBytes, oldWork
	})
	launcher, err := rootlessLauncher()
	if err != nil {
		t.Fatal(err)
	}

	build := func(id, repo, builder, store string) (string, error) {
		railpack, done, err := startBuilder(context.Background(), id, builder)
		if err != nil {
			t.Fatal(err)
		}
		defer done()
		df := ""
		if builder != "" {
			df = railpackFence
		}
		if store != "" {
			df = ownStoreFence + df
		}
		s, df, err := startBuildStore(store, df, railpack)
		if err != nil {
			t.Fatal(err)
		}
		rootfs := filepath.Join(dataRoot, "templates", id, "rootfs.ext4")
		_ = os.RemoveAll(filepath.Dir(rootfs))
		logs, err := buildTemplateFromGit(context.Background(), id, testCacheScope, id, repo, "", "", "", df, repoToken{}, nil, railpack, s, buildEnv{}, 0, 0, rootfs)
		if err == nil && !there(rootfs) {
			t.Errorf("%s: no rootfs", id)
		}
		return logs, s.explain(err, logs)
	}
	fromImage := func(id, image, store string) (string, error) {
		if store != "" {
			image = ownStoreFence + image
		}
		s, image, err := startBuildStore(store, image, nil)
		if err != nil {
			t.Fatal(err)
		}
		rootfs := filepath.Join(dataRoot, "templates", id, "rootfs.ext4")
		_ = os.RemoveAll(filepath.Dir(rootfs))
		logs, err := buildTemplateFromImage(context.Background(), id, id, image, "", "", s, 0, 0, rootfs)
		return logs, s.explain(err, logs)
	}
	if image := os.Getenv("PT_STORE_E2E_CHILD_IMAGE"); image != "" {
		_, _ = fromImage("st-image-restart", image, ownStore)
		return
	}
	if repo := os.Getenv("PT_STORE_E2E_CHILD"); repo != "" { // the agent that dies
		_, _ = build("st-restart", repo, "", ownStore)
		return
	}

	// The sweep and the reaper of this test would take what a host agent here is using.
	if out, _ := exec.Command("sh", "-c", `
		pgrep -ax host-agent
		ls -d /var/platinum/data/build-stores/* /run/pt-store/* /sys/fs/cgroup/pt.slice/pt-builds.slice/r-* 2>/dev/null`).Output(); len(out) != 0 {
		t.Fatalf("not on a host in use, or one with leftovers:\n%s", out)
	}

	// This test's own scratch, for the builds that do not have it in their store.
	scratch, err := os.MkdirTemp("/tmp", "store-e2e-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(scratch) })
	if err := os.Chmod(scratch, 0o711); err != nil {
		t.Fatal(err)
	}
	rootlessWorkRoot = scratch
	t.Setenv("PT_BUILD_TMP", filepath.Join(scratch, "build-tmp"))

	// Everything a build could leave: files of pt-builder's, images, volumes and
	// containers of the shared store, cgroups, processes, mounts and work dirs.
	state := func() string {
		var all []string
		add := func(what string, lines ...string) {
			for _, l := range lines {
				all = append(all, what+" "+l)
			}
		}
		for what, args := range map[string][]string{
			"image":     {"images", "-aq", "--no-trunc"},
			"container": {"ps", "-aq", "--external"},
			"volume":    {"volume", "ls", "-q"},
		} {
			out, err := railpackPodman(launcher, args...)
			if err != nil {
				t.Fatalf("podman %q: %v: %s", args, err, out)
			}
			add(what, strings.Fields(out)...)
		}
		out, err := exec.Command("sh", "-c", `
			cd /var/lib/pt-builder && find . -mindepth 1 -maxdepth 2 ! -path './storage/*' | sed 's/^/home /'
			find .local .config .cache -type f -exec md5sum {} + 2>/dev/null | sed 's/^/home /'
			ls -A /run/pt-builder | sed 's/^/run /'
			ls -d /var/platinum/data/build-stores/* /run/pt-store/* 2>/dev/null
			cat /sys/block/loop*/loop/backing_file | grep build-stores
			ls -d /sys/fs/cgroup/pt.slice/pt-builds.slice/[!p]* /tmp/aec-* "$1"/* "$1"/build-tmp/* /var/platinum/data/build-tmp/* 2>/dev/null
			grep -ho '/run/pt-store/[^ ]*' /proc/[0-9]*/mountinfo 2>/dev/null
			ps -u pt-builder -o stat=,pid=,args= | grep -v -e '^Z' -e catatonit
			true`, "sh", scratch).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		add("", strings.Split(strings.TrimSpace(string(out)), "\n")...)
		sort.Strings(all)
		return strings.Join(all, "\n")
	}
	repo := func(files map[string]string) string {
		dir := t.TempDir()
		for name, body := range files {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if out, err := exec.Command("sh", "-c", `cd "$1" && git init -q && git add -A && git -c user.name=t -c user.email=t@t.invalid commit -qm x`, "sh", dir).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return "file://" + dir
	}
	dockerfile := func(step string) string {
		return repo(map[string]string{"Dockerfile": "FROM docker.io/library/alpine:3.20 AS one\n" +
			"RUN --mount=type=cache,target=/c echo \"cache has $(ls /c | wc -l)\"; touch /c/f-$$; cat /proc/sys/kernel/random/uuid > /made\n" +
			"FROM docker.io/library/alpine:3.20\nCOPY --from=one /made /made\nRUN " + step + "\nCMD [\"sleep\", \"1\"]\n"})
	}
	waitFor := func(t *testing.T, what string, ok func() bool) {
		t.Helper()
		for end := time.Now().Add(40 * time.Second); !ok(); time.Sleep(50 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("no %s", what)
			}
		}
	}
	glob := func(pattern string) []string { m, _ := filepath.Glob(pattern); return m }
	running := func(mark string) func() bool {
		return func() bool { return exec.Command("pgrep", "-xf", "sleep "+mark).Run() == nil }
	}

	// The shared store as every other build has it: warm, and it must stay so.
	// One stage: the prune after every build takes the untagged stage of two.
	shared := repo(map[string]string{"Dockerfile": "FROM docker.io/library/alpine:3.20\n" +
		"RUN --mount=type=cache,target=/c echo \"cache has $(ls /c | wc -l)\"; touch /c/f-$$\n" +
		"RUN cat /proc/sys/kernel/random/uuid > /made\nCMD [\"sleep\", \"1\"]\n"})
	if logs, err := build("st-shared", shared, "", ""); err != nil {
		t.Fatalf("a build in the shared store: %v\n%s", err, logs)
	}
	before := state()
	unchanged := func(t *testing.T) {
		t.Helper()
		was, is := strings.Split(before, "\n"), strings.Split(state(), "\n")
		for _, l := range is {
			if !slices.Contains(was, l) {
				t.Errorf("left: %s", l)
			}
		}
		for _, l := range was {
			if !slices.Contains(is, l) {
				t.Errorf("lost: %s", l)
			}
		}
	}

	t.Run("a success, twice, beside the shared store", func(t *testing.T) {
		for i := 0; i < 2; i++ {
			logs, err := build("st-own", shared, "", ownStore)
			if err != nil {
				t.Fatalf("%v\n%s", err, logs)
			}
			if strings.Contains(logs, "Using cache") || !strings.Contains(logs, "cache has 0") {
				t.Errorf("it did not start from nothing:\n%s", logs)
			}
			unchanged(t)
		}
		logs, err := build("st-shared", shared, "", "")
		if n := strings.Count(logs, "Using cache"); err != nil || n < 2 {
			t.Errorf("the shared store lost its steps (%d): %v\n%s", n, err, logs)
		}
		before = state() // a build of the shared store writes its blob cache
	})
	t.Run("two at once", func(t *testing.T) {
		errs := make(chan error, 2)
		for i := 0; i < 2; i++ {
			go func() {
				logs, err := build(fmt.Sprintf("st-two-%d", i), shared, "", ownStore)
				if err == nil && strings.Contains(logs, "Using cache") {
					err = fmt.Errorf("one had the other's steps:\n%s", logs)
				}
				errs <- err
			}()
		}
		for i := 0; i < 2; i++ {
			if err := <-errs; err != nil {
				t.Error(err)
			}
		}
		unchanged(t)
	})
	// Every namespace made while a store is mounted starts with a copy of that mount.
	t.Run("one that ends while another goes on", func(t *testing.T) {
		stores := func() int { return len(glob("/var/platinum/data/build-stores/*")) }
		start := func(id, step, store string) chan error {
			done := make(chan error, 1)
			repo := dockerfile(step)
			go func() { _, err := build(id, repo, "", store); done <- err }()
			return done
		}
		for _, c := range []struct {
			name, store string
			longFirst   bool
		}{
			{"an own store, begun before", ownStore, true},
			{"an own store, begun after", ownStore, false},
			{"the shared store and its pause process, begun after", "", false},
		} {
			if c.store == "" { // the next build of the shared store starts another
				pid, err := os.ReadFile("/run/pt-builder/libpod/tmp/pause.pid")
				if err != nil {
					t.Fatal(err)
				}
				if out, err := exec.Command("kill", "-9", strings.TrimSpace(string(pid))).CombinedOutput(); err != nil {
					t.Fatalf("%v: %s", err, out)
				}
			}
			var long, short chan error
			startLong := func() {
				long = start("st-long", "sleep 987004", c.store)
				waitFor(t, "long build", running("987004"))
			}
			if c.longFirst {
				startLong()
			}
			short = start("st-short", "sleep 987005", ownStore)
			waitFor(t, "short build", running("987005"))
			if !c.longFirst {
				startLong()
			}
			both := stores()
			cancelTemplateBuild("st-short")
			<-short
			if n := stores(); n != both-1 {
				t.Errorf("%s: %d stores with both builds, %d after the short one", c.name, both, n)
			}
			if !running("987004")() {
				t.Errorf("%s: the other build stopped", c.name)
			}
			cancelTemplateBuild("st-long")
			<-long
			if c.store == "" {
				// A cancelled build of the shared store leaves its leaf and its containers.
				for _, leaf := range glob("/sys/fs/cgroup/pt.slice/pt-builds.slice/r-*") {
					if err := errors.Join(killBuildLeaf(leaf), removeLeaf(leaf)); err != nil {
						t.Error(err)
					}
				}
				before = state()
			}
			unchanged(t)
		}
	})
	t.Run("a failure", func(t *testing.T) {
		if logs, err := build("st-fail", dockerfile("(sleep 987001 &) ; exit 3"), "", ownStore); err == nil || !strings.Contains(err.Error(), "exit status 3") {
			t.Errorf("%v\n%s", err, logs)
		}
		if running("987001")() {
			t.Error("a process of the build still runs")
		}
		unchanged(t)
	})
	t.Run("a cancel, in a step and in the export", func(t *testing.T) {
		for id, c := range map[string]struct {
			repo    string
			reached func() bool
		}{
			"st-cancel": {dockerfile("sleep 987002"), running("987002")},
			"st-cancel-export": {dockerfile("dd if=/dev/zero of=/big bs=1M count=300"), func() bool {
				return len(glob("/run/pt-store/*/build-tmp/*/rootfs.tar")) > 0
			}},
		} {
			done := make(chan error, 1)
			go func() { _, err := build(id, c.repo, "", ownStore); done <- err }()
			waitFor(t, id, c.reached)
			cancelTemplateBuild(id)
			select {
			case err := <-done:
				if err == nil {
					t.Errorf("%s: built", id)
				}
			case <-time.After(30 * time.Second):
				t.Fatalf("%s outlived its cancel", id)
			}
			unchanged(t)
		}
	})
	t.Run("more than its disk, and more than the host's", func(t *testing.T) {
		full := ownStoreBytes
		ownStoreBytes = 2 << 30
		defer func() { ownStoreBytes = full }()
		diskFree := func() int64 { avail, _, _ := dataDiskStatfs(); return avail }
		was, least := diskFree(), int64(0)
		done := make(chan error, 1)
		go func() {
			_, err := build("st-full", dockerfile("dd if=/dev/zero of=/big bs=1M count=9000"), "", ownStore)
			done <- err
		}()
		for err := error(nil); err == nil; time.Sleep(100 * time.Millisecond) {
			least = max(least, was-diskFree())
			select {
			case err = <-done:
				if err == nil {
					t.Fatal("built")
				}
				if !strings.Contains(err.Error(), "ran out of disk space, of which it can use 2 GiB") {
					t.Error(err)
				}
			default:
			}
		}
		// Others write to this disk too. The disk under a data dir that is itself a file
		// sees only what was written, so there the store looks smaller than it is.
		_, loop := sysDiskProbe.backing(dataRoot)
		if least > ownStoreBytes+1<<30 || !loop && least < ownStoreBytes {
			t.Errorf("the build took %d MiB of the data disk", least>>20)
		}
		unchanged(t)
		// A sparse file takes nothing, and its zeros in a layer do.
		if logs, err := build("st-sparse", dockerfile("truncate -s 20G /big"), "", ownStore); err == nil || !strings.Contains(err.Error(), "ran out of disk space") {
			t.Errorf("%v\n%s", err, logs)
		}
		unchanged(t)
		_, total, _ := dataDiskStatfs()
		ownStoreBytes = diskFree() - ownStoreKeep(total)
		_, err := build("st-refused", shared, "", ownStore)
		if err == nil || !strings.Contains(err.Error(), "no room on this host") {
			t.Error(err)
		}
		unchanged(t)
	})
	t.Run("more than its memory", func(t *testing.T) {
		buildMemory(t, 1)
		if logs, err := build("st-memory", dockerfile("a=x; while :; do a=$a$a; done"), "", ownStore); err != (errBuildMemory{1}) {
			t.Errorf("%v\n%s", err, logs)
		}
		unchanged(t)
	})
	t.Run("an agent that is killed and started again", func(t *testing.T) {
		agent := exec.Command(os.Args[0], "-test.run", "^TestOwnStoreE2E$")
		agent.Env = append(os.Environ(), "PT_STORE_E2E_CHILD="+dockerfile("sleep 987003"))
		if err := agent.Start(); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "step", running("987003"))
		if stores := glob("/var/platinum/data/build-stores/*"); len(stores) != 1 {
			t.Errorf("the build's store: %q", stores)
		}
		_ = agent.Process.Kill()
		_ = agent.Wait()
		// As main does.
		for i := 0; i < 3 && reapOrphanedBuilds("startup") > 0; i++ {
			time.Sleep(200 * time.Millisecond)
		}
		if n := sweepBuildStores(); n != 1 {
			t.Errorf("swept %d", n)
		}
		if running("987003")() {
			t.Error("a process of the build still runs")
		}
		unchanged(t)
	})
	// From its pull to rootfs.ext4 an image is in the build's store and nowhere else.
	t.Run("an image", func(t *testing.T) {
		const image = "docker.io/library/python:3.12-slim"
		exporting := func() bool { return len(glob("/run/pt-store/*/build-tmp/*/rootfs.tar")) > 0 }
		started := make(chan error, 2)
		for i := 0; i < 2; i++ {
			go func() {
				logs, err := fromImage(fmt.Sprintf("st-image-%d", i), image, ownStore)
				if err != nil {
					err = fmt.Errorf("%w\n%s", err, logs)
				}
				started <- err
			}()
		}
		waitFor(t, "second store", func() bool { return len(glob("/run/pt-store/*")) == 2 })
		for i := 0; i < 2; i++ {
			if err := <-started; err != nil {
				t.Error(err)
			}
		}
		unchanged(t)

		go func() { _, err := fromImage("st-image-cancel", image, ownStore); started <- err }()
		waitFor(t, "export", exporting)
		cancelTemplateBuild("st-image-cancel")
		if err := <-started; err == nil {
			t.Error("built after its cancel")
		}
		unchanged(t)

		agent := exec.Command(os.Args[0], "-test.run", "^TestOwnStoreE2E$")
		agent.Env = append(os.Environ(), "PT_STORE_E2E_CHILD_IMAGE="+image)
		if err := agent.Start(); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "export", exporting)
		_ = agent.Process.Kill()
		_ = agent.Wait()
		for i := 0; i < 3 && reapOrphanedBuilds("startup") > 0; i++ {
			time.Sleep(200 * time.Millisecond)
		}
		if n := sweepBuildStores(); n != 1 {
			t.Errorf("swept %d", n)
		}
		unchanged(t)
	})
	t.Run("an app without a Dockerfile", func(t *testing.T) {
		if os.Getenv("PT_STORE_E2E_RAILPACK") != "1" {
			t.Skip("PT_STORE_E2E_RAILPACK=1, with the egress guard")
		}
		if err := ensureBuildGuard(); err != nil {
			t.Fatalf("the build egress guard: %v", err)
		}
		full := ownStoreBytes
		ownStoreBytes = 8 << 30
		defer func() { ownStoreBytes = full }()
		logs, err := build("st-app", repo(map[string]string{
			"package.json": `{"name":"a","version":"1.0.0","engines":{"node":"22.x"},"scripts":{"start":"node index.js"}}`,
			"index.js":     `require("http").createServer((q,s)=>s.end("ok")).listen(process.env.PORT||8080)`,
		}), railpackBuilder, ownStore)
		if err != nil {
			t.Errorf("%v\n%s", err, logs)
		}
		unchanged(t)
	})
	t.Run("the shared store still builds", func(t *testing.T) {
		if logs, err := build("st-shared", shared, "", ""); err != nil || !strings.Contains(logs, "Using cache") {
			t.Errorf("%v\n%s", err, logs)
		}
	})
}
