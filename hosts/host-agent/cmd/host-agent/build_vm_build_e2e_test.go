package main

import (
	"archive/tar"
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

const buildVMTestBase = "FROM mirror.gcr.io/library/debian:12-slim\n"

// buildVMBuilds is what the tests below build with: the real thing, but for the
// control plane, whose log posts said returns, and the store the source comes from.
func buildVMBuilds(t *testing.T) (build func(ctx context.Context, req buildVMRequest, files map[string]string) (rootfs, logs string, err error), said func() string) {
	buildVMHost(t)
	t.Setenv("PT_BUILD_VM", "1")
	script, err := filepath.Abs("../../../../infra/scripts/template-from-docker.sh")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PT_TEMPLATE_BUILDER", script)
	oldDisk := sysDiskProbe
	t.Cleanup(func() { sysDiskProbe = oldDisk })
	sysDiskProbe.backing = func(string) (string, bool) { return "", false } // a test host's may be a sparse file
	var mu sync.Mutex
	var posts strings.Builder
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p struct{ Chunk string }
		_ = json.NewDecoder(r.Body).Decode(&p)
		mu.Lock()
		posts.WriteString(p.Chunk)
		mu.Unlock()
		_, _ = w.Write([]byte("{}"))
	}))
	t.Cleanup(cp.Close)
	oldURL, oldFetch, oldOK := cpURL, fetchBuildContext, buildVMChecked.ok.Swap(true) // checked by TestBuildVME2ECheck
	cpURL = cp.URL
	t.Cleanup(func() { cpURL, fetchBuildContext = oldURL, oldFetch; buildVMChecked.ok.Store(oldOK) })

	return func(ctx context.Context, req buildVMRequest, files map[string]string) (string, string, error) {
		fetchBuildContext = func(_ context.Context, _, to string) error { return os.WriteFile(to, contextOf(files), 0o600) }
		if req.Op == "" {
			req.Op = "template.build_from_context"
		}
		req.TemplateID, req.TemplateName = cmp.Or(req.TemplateID, "tpl_vm"), cmp.Or(req.TemplateName, "vmtest")
		rootfs := filepath.Join(dataRoot, "templates", req.TemplateName, "rootfs.ext4")
		t.Cleanup(func() { _ = os.RemoveAll(filepath.Dir(rootfs)) })
		t0 := time.Now()
		logs, err := buildTemplateInVM(ctx, req, "key", rootfs)
		t.Logf("built in %s: %v", time.Since(t0).Round(time.Millisecond), err)
		return rootfs, logs, err
	}, func() string { mu.Lock(); defer mu.Unlock(); return posts.String() }
}

func contextOf(files map[string]string) []byte {
	var tgz bytes.Buffer
	zw := gzip.NewWriter(&tgz)
	tw := tar.NewWriter(zw)
	for name, body := range files {
		_ = tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write([]byte(body))
	}
	_, _ = tw.Close(), zw.Close()
	return tgz.Bytes()
}

// noDiskHolds has every build VM's disks searched for the secrets when the VM is dead.
func noDiskHolds(t *testing.T, secrets ...string) func(id string) bool {
	kill := buildVMOps.kill
	t.Cleanup(func() { buildVMOps.kill = kill })
	buildVMOps.kill = func(id string) bool {
		gone := kill(id)
		disks, _ := filepath.Glob(filepath.Join(dataRoot, "vms", id, "*.*"))
		for _, secret := range secrets {
			if out, _ := exec.Command("grep", append([]string{"-lF", "--", secret}, disks...)...).Output(); len(disks) < 3 || len(out) > 0 {
				t.Errorf("of %v, these hold the secret: %q", disks, out)
			}
		}
		return gone
	}
	return buildVMOps.kill
}

func TestBuildVME2EBuild(t *testing.T) {
	build, said := buildVMBuilds(t)
	secret := fmt.Sprintf("s3cret-%08d", os.Getpid()) // not in this binary, which is on the tools disk
	kill := noDiskHolds(t, secret)
	buildVMOps.kill = func(id string) bool {
		gone := kill(id)
		if out, _ := exec.Command("grep", "-lF", "--", fmt.Sprint("length ", len(secret)), filepath.Join(dataRoot, "vms", id, "rootfs.ext4")).Output(); len(out) == 0 {
			t.Error("the check above finds nothing, whatever is there")
		}
		return gone
	}
	rootfs, logs, err := build(context.Background(), buildVMRequest{
		Dockerfile: "app/Dockerfile", MaxSizeMb: 2048,
		Env: buildEnv{Vars: map[string]string{"TOKEN": secret}, Key: strings.Repeat("ab", 16), Secrets: []string{"TOKEN"}},
	}, map[string]string{
		"app/hello": "hello",
		"app/Dockerfile": buildVMTestBase + `COPY app/hello /srv/hello
RUN <<EOF
echo "length ${#TOKEN}" > /srv/token
echo from the heredoc > /srv/heredoc
cat /sys/block/vd*/serial | grep -o pt-build-out > /srv/disk
EOF
WORKDIR /srv
CMD ["sleep", "infinity"]
`})
	if err != nil {
		t.Fatalf("%v\n%s", err, logs)
	}
	for file, want := range map[string]string{"/srv/hello": "hello", "/srv/token": fmt.Sprintf("length %d\n", len(secret)), "/srv/heredoc": "from the heredoc\n",
		// What verify/giga/checks_build_vm.py knows a build VM by.
		"/srv/disk": "pt-build-out\n",
	} {
		if out, err := exec.Command("debugfs", "-R", "cat "+file, rootfs).Output(); string(out) != want {
			t.Errorf("%s holds %q, want %q (%v)", file, out, want, err)
		}
	}
	// As in a template built beside a VM: a sandbox has no inode tables to write.
	if out, _ := exec.Command("sh", "-c", "dumpe2fs "+rootfs+" 2>/dev/null | grep '^Group [0-9]' | grep -vc ITABLE_ZEROED").Output(); string(out) != "0\n" {
		t.Errorf("%s groups with inode tables that are not known to be zeros", out)
	}
	if all := said(); !strings.Contains(all, "COPY app/hello /srv/hello") || !strings.Contains(all, "template ready") {
		t.Errorf("the control plane got %d bytes of log:\n%s", len(all), all)
	}
	if !strings.Contains(logs, "---- template-from-docker.sh ----") {
		t.Errorf("the log is %q", logs)
	}
	if ok, why, _ := gateBuildOnBootTest("tpl_vm", rootfs, logs); !ok {
		t.Errorf("it does not boot: %s", why)
	}
}

func TestBuildVME2EBuildFails(t *testing.T) {
	build, said := buildVMBuilds(t)
	for _, c := range []struct{ name, run, want string }{
		{"a step", "RUN echo what went wrong >&2; exit 3", "podman build: exit status 3"},
		{"memory", "RUN tail /dev/zero", "the build needed more memory than the "},
		{"disk", "RUN fallocate -l 300G /big", "the build ran out of disk space, of which it can use 64 GiB"},
		{"too large", "RUN head -c 700M /dev/urandom > /big", "the template size cap is 512 MB"},
	} {
		t.Run(c.name, func(t *testing.T) {
			rootfs, logs, err := build(context.Background(), buildVMRequest{MaxSizeMb: 512}, map[string]string{"Dockerfile": buildVMTestBase + c.run + "\n"})
			if err == nil || !strings.Contains(err.Error()+logs, c.want) {
				t.Errorf("err = %v, want %q\n%s", err, c.want, logs)
			}
			if _, err := os.Stat(rootfs); err == nil {
				t.Error("it left a template")
			}
		})
	}
	t.Run("a cancel", func(t *testing.T) {
		b, done, err := startBuilder(context.Background(), "tpl_vm", "")
		if err != nil {
			t.Fatal(err)
		}
		defer done()
		before := len(said())
		go func() {
			for !strings.Contains(said()[before:], "now sleeping") {
				time.Sleep(20 * time.Millisecond)
			}
			cancelTemplateBuild("tpl_vm")
		}()
		if _, logs, err := build(b.ctx, buildVMRequest{}, map[string]string{"Dockerfile": buildVMTestBase + "RUN echo now sleeping; sleep 300\n"}); !errors.Is(err, errBuildCancelled) || !strings.Contains(logs, "now sleeping") {
			t.Errorf("err = %v\n%s", err, logs)
		}
	})
}

// stopBuild stops podman and what it runs steps with. A step that only sleeps is not
// enough: podman looks after it all the time, which counts as work with or without a VM.
const stopBuild = `for p in /proc/[0-9]*; do read -r c < $p/comm; case "$c" in podman|exe|crun|runc) kill -STOP ${p#/proc/};; esac; done 2>/dev/null; true`

// A step that says nothing but works is alive to the control plane, and a build that
// stands still is not, in a VM as beside one. With PT_BUILD_VM_E2E=usual the builds of a
// host without VMs are asked, which must have no other podman.
func TestBuildVME2EStandsStill(t *testing.T) {
	const quiet, still = 70, "RUN echo now still; sleep 1000\n"
	files := map[string]string{"Dockerfile": buildVMTestBase +
		fmt.Sprintf("RUN echo now quiet; end=$(($(date +%%s)+%d)); while [ $(date +%%s) -lt $end ]; do sleep 0.3; done\n", quiet) + still}
	var build func(ctx context.Context) error
	var stop func() error
	if os.Getenv("PT_BUILD_VM_E2E") == "usual" {
		old, oldFetch := dataRoot, fetchBuildContext
		oldClient := s3Client
		t.Cleanup(func() { dataRoot, fetchBuildContext, s3Client = old, oldFetch, oldClient })
		dataRoot, s3Client = "/var/platinum/data", &s3.Client{}
		fetchBuildContext = func(_ context.Context, _, to string) error { return os.WriteFile(to, contextOf(files), 0o600) }
		initLaunchMode()
		build = func(ctx context.Context) error {
			_, err := buildTemplateFromContext(ctx, "tpl_still", "", "vmtest", "key", "", "", nil, nil, buildEnv{}, 0, 0, filepath.Join(dataRoot, "templates", "vmtest", "rootfs.ext4"))
			return err
		}
		stop = func() error { return exec.Command("sh", "-c", stopBuild).Run() }
	} else {
		inVM, _ := buildVMBuilds(t)
		var vm atomic.Value
		boot := buildVMOps.boot
		t.Cleanup(func() { buildVMOps.boot = boot })
		buildVMOps.boot = func(id string, cid uint32, ipIdx, rootDiskGb int) error {
			vm.Store(id)
			return boot(id, cid, ipIdx, rootDiskGb)
		}
		stop = func() error {
			_, err := buildVMOps.call(context.Background(), vm.Load().(string), buildVMReq{Op: "proc_start", Cmd: []string{"sh", "-c", stopBuild}})
			return err
		}
		build = func(ctx context.Context) error {
			_, _, err := inVM(ctx, buildVMRequest{TemplateID: "tpl_still"}, files)
			return err
		}
	}
	b := &railpackBuild{}
	b.ctx, b.cancel = context.WithTimeout(context.Background(), 10*time.Minute)
	defer b.cancel()
	var mu sync.Mutex
	none, worst, t0 := 0, 0, time.Now()
	var stoodStill time.Time
	var found time.Duration
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p struct {
			Chunk    string
			Progress bool
		}
		_ = json.NewDecoder(r.Body).Decode(&p)
		mu.Lock()
		defer mu.Unlock()
		if none++; p.Progress {
			none = 0
		}
		if strings.Contains(p.Chunk, "\nnow still") || strings.HasPrefix(p.Chunk, "now still") {
			stoodStill = time.Now()
			if err := stop(); err != nil {
				t.Error(err)
			}
		}
		t.Logf("%4.0f s: progress %v, %d bytes", time.Since(t0).Seconds(), p.Progress, len(p.Chunk))
		if stoodStill.IsZero() {
			worst = max(worst, none)
		} else if none == 4 && found == 0 {
			found = time.Since(stoodStill)
			cancelTemplateBuild("tpl_still")
			b.cancel()
		}
	}))
	defer cp.Close()
	old := cpURL
	cpURL = cp.URL
	defer func() { cpURL = old }()
	err := build(b.ctx)
	mu.Lock()
	defer mu.Unlock()
	if worst > 1 {
		t.Errorf("a quiet step that works: %d heartbeats in a row without progress", worst)
	}
	if found == 0 {
		t.Fatalf("a build that stands still looks alive: %v", err)
	}
	t.Logf("stood still: 4 heartbeats in a row without progress after %s", found.Round(time.Second))
}

// Two builds asked for at the same time: one waits for the other, and each makes its own template.
func TestBuildVME2ETwoAtOnce(t *testing.T) {
	build, _ := buildVMBuilds(t)
	boot := buildVMOps.boot
	t.Cleanup(func() { buildVMOps.boot = boot })
	buildVMOps.boot = func(id string, cid uint32, ipIdx, rootDiskGb int) error {
		if jails, _ := filepath.Glob(filepath.Join(dataRoot, "vms", buildVMPrefix+"*")); len(jails) != 1 {
			t.Errorf("VMs at once: %v", jails)
		}
		return boot(id, cid, ipIdx, rootDiskGb)
	}
	var wg sync.WaitGroup
	for _, id := range []string{"one", "two"} {
		wg.Go(func() {
			rootfs, logs, err := build(context.Background(), buildVMRequest{Op: "template.build_from_spec", TemplateID: "tpl_vm_" + id, TemplateName: "vmtest-" + id,
				BaseImage: "mirror.gcr.io/library/debian:12-slim", MaxSizeMb: 2048, Steps: []map[string]any{{"op": "run", "cmd": "echo " + id + " > /srv/which"}}}, nil)
			if err != nil {
				t.Errorf("%s: %v\n%s", id, err, logs)
			} else if out, _ := exec.Command("debugfs", "-R", "cat /srv/which", rootfs).Output(); string(out) != id+"\n" {
				t.Errorf("the template of %s holds %q", id, out)
			}
		})
	}
	wg.Wait()
}

func TestBuildVME2ESpec(t *testing.T) {
	build, _ := buildVMBuilds(t)
	rootfs, logs, err := build(context.Background(), buildVMRequest{Op: "template.build_from_spec", BaseImage: "mirror.gcr.io/library/debian:12-slim", MaxSizeMb: 2048,
		Steps: []map[string]any{{"op": "run", "cmd": "set -e\necho one > /srv/spec"}, {"op": "kernel_modules", "profile": "container"}}}, nil)
	if err != nil {
		t.Fatalf("%v\n%s", err, logs)
	}
	if out, _ := exec.Command("debugfs", "-R", "cat /srv/spec", rootfs).Output(); string(out) != "one\n" {
		t.Errorf("/srv/spec holds %q", out)
	}
	if out, _ := exec.Command("sh", "-c", "debugfs -R 'ls -p /usr/lib/modules/6.8.0-88-generic/kernel/net/netfilter' "+rootfs+" | wc -l").Output(); len(out) < 3 {
		t.Errorf("not all of the kernel's modules are in it: %s", out)
	}
}

func TestBuildVME2EGitAndImage(t *testing.T) {
	build, _ := buildVMBuilds(t)
	const commit = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d"
	t.Run("git", func(t *testing.T) {
		if _, logs, err := build(context.Background(), buildVMRequest{Op: "template.build_from_git", Repo: "https://github.com/octocat/Hello-World", Commit: commit}, nil); err == nil ||
			!strings.Contains(err.Error(), "nixpacks") {
			t.Errorf("err = %v\n%s", err, logs)
		}
	})
	t.Run("an image", func(t *testing.T) {
		rootfs, logs, err := build(context.Background(), buildVMRequest{Op: "template.build_from_image", Image: "mirror.gcr.io/library/alpine:3.20"}, nil)
		if err != nil {
			t.Fatalf("%v\n%s", err, logs)
		}
		if st, err := os.Stat(rootfs); err != nil || st.Size() > 1<<30 {
			t.Errorf("%v, %v", st, err)
		}
	})
}

// Apps without a Dockerfile: from an uploaded folder, with a secret variable, and one
// whose build fails.
func TestBuildVME2ERailpack(t *testing.T) {
	build, said := buildVMBuilds(t)
	secret := fmt.Sprintf("s3cret-%08d", os.Getpid())
	noDiskHolds(t, secret)
	app := map[string]string{
		"package.json": `{"name":"x","version":"1.0.0","scripts":{"build":"node build.js","start":"node index.js"}}`,
		"build.js":     `require("fs").writeFileSync("made", "token of " + (process.env.TOKEN || "").length)`,
		"index.js":     `require("http").createServer((q, r) => r.end("hi")).listen(process.env.PORT || 3000)`,
	}
	req := buildVMRequest{Builder: railpackBuilder, MaxSizeMb: 4096,
		Env: buildEnv{Vars: map[string]string{"TOKEN": secret}, Key: strings.Repeat("ab", 16), Secrets: []string{"TOKEN"}}}
	rootfs, logs, err := build(context.Background(), req, app)
	if err != nil {
		t.Fatalf("%v\n%s", err, logs)
	}
	if out, _ := exec.Command("debugfs", "-R", "cat /app/made", rootfs).Output(); string(out) != "token of 15" {
		t.Errorf("/app/made holds %q", out)
	}
	if ok, why, _ := gateBuildOnBootTest("tpl_vm", rootfs, logs); !ok {
		t.Errorf("it does not boot: %s", why)
	}

	app["build.js"] = "process.exit(7)"
	if _, logs, err = build(context.Background(), req, app); err == nil || !strings.HasPrefix(err.Error(), railpackFailedPrefix) {
		t.Errorf("a step that fails: %v\n%s", err, logs)
	}
	if strings.Contains(said(), secret) {
		t.Error("the log has the secret")
	}
}

// A repository of plain files with one folder kept: a site, and no template.
func TestBuildVME2ESite(t *testing.T) {
	build, _ := buildVMBuilds(t)
	var site []byte
	store := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { site, _ = io.ReadAll(r.Body) }))
	defer store.Close()
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"url": store.URL})
	}))
	defer cp.Close()
	cpURL = cp.URL // buildVMBuilds puts it back
	req := buildVMRequest{Op: "template.build_from_git", Repo: "https://github.com/octocat/Spoon-Knife", Commit: "d0dd1f61b33d64e29d8bc1372a94ef6a2fee76a9",
		Builder: railpackBuilder, Site: &siteFolder{dir: ".", commandID: "cmd_1"}}
	rootfs, logs, err := build(context.Background(), req, nil)
	if err != nil {
		t.Fatalf("%v\n%s", err, logs)
	}
	if got := unpacked(t, site); !strings.Contains(got["index.html"], "<html") || got["styles.css"] == "" || got["Caddyfile"] != "" {
		t.Errorf("the site has %d files\n%s", len(got), logs)
	}
	if _, err := os.Stat(rootfs); err == nil {
		t.Error("it is a template too")
	}

	site, req.Site = nil, &siteFolder{dir: "dist", commandID: "cmd_2"}
	if _, _, err := build(context.Background(), req, nil); err == nil || !strings.HasPrefix(err.Error(), siteRefused+`there is no folder "dist"`) || site != nil {
		t.Errorf("a folder that is not there: %v, %d bytes", err, len(site))
	}
}
