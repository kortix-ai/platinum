package main

import (
	"context"
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// The real thing, from a repository to rootfs.ext4. Needs root, pt-builder
// (infra/scripts/ensure-build-rootless.sh), the build slice, the network and
// PT_TEMPLATE_BUILDER:
//
//	PT_RAILPACK_E2E=1 PT_BUILD_ROOTLESS=1 PT_RAILPACK_APPS=$PWD/../../verify/giga/fixtures/railpack go test ./cmd/host-agent -run TestRailpackE2E -v
func TestRailpackE2E(t *testing.T) {
	if os.Getenv("PT_RAILPACK_E2E") != "1" {
		t.Skip("needs a build host: PT_RAILPACK_E2E=1 (see the comment)")
	}
	useBuildSliceV.Store(true)
	oldHome := rootlessHome // nowhere, by TestMain
	rootlessHome = "/var/lib/pt-builder"
	t.Cleanup(func() { rootlessHome = oldHome })
	if err := ensureBuildGuard(); err != nil {
		t.Fatalf("the build egress guard: %v", err)
	}
	launcher, err := rootlessLauncher()
	if err != nil {
		t.Fatal(err)
	}
	left := func() string {
		var all []string
		for _, args := range [][]string{
			{"ps", "-aq", "--external", "--filter", "label=" + railpackLabel},
			{"volume", "ls", "-q", "--filter", "label=" + railpackLabel},
		} {
			out, err := railpackPodman(launcher, args...)
			if err != nil {
				t.Fatalf("podman %q: %v: %s", args, err, out)
			}
			all = append(all, out)
		}
		leaves, _ := filepath.Glob(filepath.Join(buildCgroupRoot, "pt.slice", "pt-builds.slice", "r-*"))
		work, _ := filepath.Glob("/tmp/aec-git-*")
		return strings.TrimSpace(strings.Join(append(append(all, leaves...), work...), " "))
	}
	repo := func(t *testing.T, files map[string]string) string {
		dir := t.TempDir()
		for name, body := range files {
			p := filepath.Join(dir, name)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		out, err := exec.Command("sh", "-c", `cd "$1" && git init -q && git add -A && git -c user.name=t -c user.email=t@t.invalid commit -qm x`, "sh", dir).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return "file://" + dir
	}
	buildWith := func(id, repo, subdir string, env buildEnv) (string, error) {
		rootfs := filepath.Join(dataRoot, "templates", id, "rootfs.ext4")
		railpack, done, err := startBuilder(context.Background(), id, railpackBuilder)
		if err != nil {
			t.Fatal(err)
		}
		defer done()
		logs, err := buildTemplateFromGit(context.Background(), id, "", id, repo, "", "", subdir, railpackFence, repoToken{}, nil, railpack, nil, env, 0, 0, rootfs)
		if err == nil {
			if st, serr := os.Stat(rootfs); serr != nil || st.Size() == 0 {
				t.Errorf("%s: no rootfs: %v", id, serr)
			}
		}
		return logs, err
	}
	build := func(id, repo, subdir string) (string, error) { return buildWith(id, repo, subdir, buildEnv{}) }
	node := func(script string) map[string]string {
		return map[string]string{
			"package.json": `{"name":"a","version":"1.0.0","engines":{"node":"22.x"},"scripts":{"build":"` + script + `","start":"node index.js"}}`,
			"index.js":     `require("http").createServer((q,s)=>s.end("node "+process.version+" "+process.cwd()+"\n")).listen(process.env.PORT||8080)`,
		}
	}

	t.Run("two at once, one of them python in a directory", func(t *testing.T) {
		var wg sync.WaitGroup
		for id, r := range map[string][2]string{
			"rp-node": {repo(t, node("grep CapEff /proc/self/status; ls -d /proc/[0-9]* | wc -l")), ""},
			"rp-py": {repo(t, map[string]string{
				"api dir/requirements.txt": "flask==3.1.2\n",
				"api dir/main.py":          "import os\nfrom flask import Flask\napp = Flask(__name__)\n@app.get('/')\ndef i(): return 'python ' + os.getcwd() + '\\n'\napp.run('0.0.0.0', int(os.environ.get('PORT', 8080)))\n",
			}), "api dir"},
		} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				logs, err := build(id, r[0], r[1])
				t.Logf("%s: %v\n%s", id, err, logs)
				if err != nil {
					t.Errorf("%s: %v", id, err)
				}
			}()
		}
		wg.Wait()
		if l := left(); l != "" {
			t.Errorf("left: %s", l)
		}
	})
	t.Run("a step over the build's memory ends the build, and says so", func(t *testing.T) {
		buildMemory(t, 2)
		files := node("node hog.js")
		files["hog.js"] = "const a=[];for(;;)a.push(Buffer.alloc(1<<26,1))"
		if logs, err := build("rp-memory", repo(t, files), ""); err != (errBuildMemory{2}) {
			t.Errorf("%v\n%s", err, logs)
		}
		if l := left(); l != "" {
			t.Errorf("left: %s", l)
		}
	})
	// The apps apps.railpack_* deploys: a language is taken because one of its apps
	// was built here, not because Railpack names it.
	t.Run("the fixture apps", func(t *testing.T) {
		dirs, _ := filepath.Glob(filepath.Join(os.Getenv("PT_RAILPACK_APPS"), "*"))
		if len(dirs) == 0 {
			t.Skip("PT_RAILPACK_APPS names none (verify/giga/fixtures/railpack)")
		}
		for _, dir := range dirs {
			name := filepath.Base(dir)
			files := map[string]string{}
			if err := fs.WalkDir(os.DirFS(dir), ".", func(p string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return err
				}
				b, err := os.ReadFile(filepath.Join(dir, p))
				files[p] = string(b)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			t0 := time.Now()
			logs, err := build("rp-app-"+name, repo(t, files), "")
			t.Logf("%s: %.1fs, %v", name, time.Since(t0).Seconds(), err)
			if err != nil {
				t.Errorf("%s\n%s", name, logs)
			}
		}
		if l := left(); l != "" {
			t.Errorf("left: %s", l)
		}
	})
	t.Run("build variables reach the steps and stay out of the image, the log and every argv", func(t *testing.T) {
		const secret = "s3cr3t-it's-9f2c"
		files := node("node check.js && sleep 3")
		files["check.js"] = `const {TOKEN,EMPTY}=process.env;require("fs").writeFileSync("seen",TOKEN.length+" "+(EMPTY===""));console.log("CHECKED")`
		files[".containerignore"], files["private.txt"] = "private.txt\n", "kept out" // honoured, by the name Railpack reads
		stop, leaked := make(chan struct{}), make(chan string, 1)
		go func() {
			defer close(leaked)
			for {
				select {
				case <-stop:
					return
				case <-time.After(50 * time.Millisecond):
				}
				procs, _ := filepath.Glob("/proc/[0-9]*/cmdline")
				for _, p := range procs {
					if b, _ := os.ReadFile(p); strings.Contains(string(b), secret) {
						select {
						case leaked <- string(b):
						default:
						}
					}
				}
			}
		}()
		logs, err := buildWith("rp-env", repo(t, files), "", buildEnv{Vars: map[string]string{"TOKEN": secret, "EMPTY": ""}})
		close(stop)
		for l := range leaked {
			t.Errorf("a value was in an argv: %q", l)
		}
		if err != nil || !strings.Contains(logs, "CHECKED") || strings.Contains(logs, secret) {
			t.Fatalf("%v\n%s", err, logs)
		}
		root := t.TempDir()
		if out, err := exec.Command("mount", "-o", "ro,loop,noload", filepath.Join(dataRoot, "templates", "rp-env", "rootfs.ext4"), root).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		defer func() { _ = exec.Command("umount", root).Run() }()
		if b, err := os.ReadFile(filepath.Join(root, "app/seen")); err != nil || string(b) != fmt.Sprintf("%d true", len(secret)) {
			t.Errorf("the step saw %q, %v", b, err)
		}
		if _, err := os.Lstat(filepath.Join(root, "app/private.txt")); !os.IsNotExist(err) {
			t.Errorf("what .containerignore leaves out is in the image: %v", err)
		}
		if out, err := exec.Command("grep", "-rlF", secret, root).CombinedOutput(); err == nil {
			t.Errorf("the value is in the image: %s", out)
		}
		if l := left(); l != "" {
			t.Errorf("left: %s", l)
		}
	})
	t.Run("a step that fails is the tenant's", func(t *testing.T) {
		logs, err := build("rp-fail", repo(t, node("echo said-so; exit 3")), "")
		if err == nil || !isTenantBuildInputFault("template.build_from_git", err.Error(), nil) || !strings.Contains(logs, "said-so") {
			t.Errorf("%v\n%s", err, logs)
		}
		t.Log(err)
		if l := left(); l != "" {
			t.Errorf("left: %s", l)
		}
	})
	t.Run("a step reaches the internet and not this host", func(t *testing.T) {
		ln, err := net.Listen("tcp", "0.0.0.0:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		var hits atomic.Int32
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				hits.Add(1)
				_ = c.Close()
			}
		}()
		port := ln.Addr().(*net.TCPAddr).Port
		if c, err := net.Dial("tcp", ln.Addr().String()); err != nil {
			t.Fatal(err)
		} else {
			_ = c.Close()
		}
		time.Sleep(100 * time.Millisecond)
		before := hits.Load()
		files := node("node probe.js")
		files["probe.js"] = fmt.Sprintf(`const net=require("net");const t=(h,p)=>new Promise(r=>{const s=net.connect({host:h,port:p,timeout:4000});s.on("connect",()=>{s.destroy();r("open")});s.on("timeout",()=>{s.destroy();r("shut")});s.on("error",()=>r("shut"))});
(async()=>console.log("PROBE","host",await t("127.0.0.1",%d),"metadata",await t("169.254.169.254",80),"internet",await t("registry.npmjs.org",443)))()`, port)
		logs, err := build("rp-net", repo(t, files), "")
		if err != nil || !strings.Contains(logs, "PROBE host shut metadata shut internet open") || hits.Load() != before {
			t.Errorf("%v, %d connections\n%s", err, hits.Load()-before, logs)
		}
	})
	t.Run("a guard that only counts refuses", func(t *testing.T) {
		t.Setenv("PT_BUILD_EGRESS", "audit")
		if logs, err := build("rp-audit", repo(t, node("true")), ""); err == nil || !strings.Contains(err.Error(), "audit mode") || strings.Contains(logs, "Railpack 0") {
			t.Errorf("%v\n%s", err, logs)
		}
	})
	t.Run("a cancel after the build ends it too", func(t *testing.T) {
		for id, reached := range map[string]func() bool{
			"rp-cancel-archive": func() bool { // sealed, and read or imported
				m, _ := filepath.Glob("/tmp/aec-git-*/railpack-out/image.tar")
				if len(m) != 1 {
					return false
				}
				st, err := os.Stat(m[0])
				return err == nil && st.Sys().(*syscall.Stat_t).Uid == 0
			},
			"rp-cancel-bake": func() bool {
				return exec.Command("pgrep", "-f", "template-from-docker.sh.*rp-cancel-bake").Run() == nil
			},
		} {
			_ = os.RemoveAll(filepath.Join(dataRoot, "templates", id))
			done := make(chan error, 1)
			r := repo(t, node("true"))
			go func() { _, err := build(id, r, ""); done <- err }()
			for end := time.Now().Add(3 * time.Minute); !reached() && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
			}
			cancelTemplateBuild(id)
			select {
			case err := <-done:
				t.Logf("%s: %v", id, err)
				if err == nil {
					t.Errorf("%s: built", id)
				}
			case <-time.After(20 * time.Second):
				t.Fatalf("%s: outlived its cancel", id)
			}
			if _, err := os.Stat(filepath.Join(dataRoot, "templates", id, "rootfs.ext4")); err == nil {
				t.Errorf("%s: a rootfs", id)
			}
			if l := left(); l != "" {
				t.Errorf("%s: left: %s", id, l)
			}
		}
	})
	t.Run("no start command is the tenant's", func(t *testing.T) {
		_, err := build("rp-nostart", repo(t, map[string]string{"package.json": `{"name":"a"}`}), "")
		if err == nil || !isTenantBuildInputFault("template.build_from_git", err.Error(), nil) {
			t.Errorf("%v", err)
		}
		t.Log(err)
	})
	t.Run("a cancel ends the step and leaves nothing", func(t *testing.T) {
		const mark = "987654"
		done := make(chan error, 1)
		r := repo(t, node("sleep "+mark))
		go func() { _, err := build("rp-cancel", r, ""); done <- err }()
		step := func() string {
			procs, _ := filepath.Glob("/proc/[0-9]*/cmdline")
			for _, p := range procs {
				if b, _ := os.ReadFile(p); string(b) == "sleep\x00"+mark+"\x00" {
					cg, _ := os.ReadFile(filepath.Join(filepath.Dir(p), "cgroup"))
					return strings.TrimSpace(string(cg))
				}
			}
			return ""
		}
		var at string
		for end := time.Now().Add(3 * time.Minute); at == "" && time.Now().Before(end); time.Sleep(200 * time.Millisecond) {
			at = step()
		}
		t.Logf("the step runs in %s", at)
		if !strings.Contains(at, "/pt-builds.slice/r-") {
			t.Errorf("the step is not in the build's leaf: %q", at)
		}
		// The agent's own watchers, while the step prints nothing.
		reapOrphanedBuilds("test")
		time.Sleep(time.Second)
		if step() == "" {
			t.Error("the orphan reaper killed a build that runs")
		}
		if pids := railpackPIDs("rp-cancel"); len(pids) < 3 {
			t.Errorf("the build's processes are %v", pids)
		}
		if n := cancelTemplateBuild("rp-cancel"); n == 0 {
			t.Error("nothing to cancel")
		}
		select {
		case err := <-done:
			t.Logf("cancelled: %v", err)
			if err == nil || isTenantBuildInputFault("template.build_from_git", err.Error(), nil) {
				t.Errorf("a cancel is not the tenant's: %v", err)
			}
		case <-time.After(time.Minute):
			t.Fatal("the build outlived its cancel")
		}
		if at := step(); at != "" {
			t.Errorf("the step still runs in %s", at)
		}
		if l := left(); l != "" {
			t.Errorf("left: %s", l)
		}
	})
	t.Run("what an agent that died left is removed", func(t *testing.T) {
		r := railpackRun{railpackBuild: &railpackBuild{leaf: rootlessBuildCgroup()}, launcher: launcher, name: railpackLabel + "-r-1-1"}
		plan := railpackRun{railpackBuild: r.railpackBuild, launcher: launcher, name: railpackLabel + "-r-1-2"}
		// It died while it planned: no volume.
		if out, err := plan.podmanQuiet("run", "-d", "--name", plan.name, "--label", railpackLabel, "--network=host", "--cgroups=disabled",
			"--entrypoint", "sleep", railpackBuildkitImage, "987656"); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		if out, err := r.podmanQuiet("volume", "create", "--label", railpackLabel, r.name); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		if out, err := r.podmanQuiet("run", "-d", "--name", r.name, "--label", railpackLabel, "--network=host", "--cgroups=disabled",
			"-v", r.name+":/v", "--entrypoint", "sleep", railpackBuildkitImage, "987655"); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		for i := 0; i < 2; i++ { // the monitor, then the container it leaves to init
			reapOrphanedBuilds("test")
			time.Sleep(time.Second)
		}
		if b, _ := os.ReadFile(filepath.Join(r.leaf, "cgroup.procs")); len(b) > 0 {
			t.Errorf("still runs: %s", b)
		}
		railpackSweep(launcher)
		_ = os.Remove(r.leaf)
		if l := left(); l != "" {
			t.Errorf("left: %s", l)
		}
	})
}
