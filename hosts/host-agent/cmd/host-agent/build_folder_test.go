package main

import (
	"archive/tar"
	"bytes"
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
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type siteEntry struct {
	name, body, link string
	kind             byte // a file when 0
}

func siteTar(t *testing.T, entries ...siteEntry) []byte {
	t.Helper()
	var b bytes.Buffer
	w := tar.NewWriter(&b)
	for _, e := range entries {
		h := &tar.Header{Name: e.name, Typeflag: e.kind, Linkname: e.link, Mode: 0o600, Size: int64(len(e.body))}
		if e.kind == 0 {
			h.Typeflag = tar.TypeReg
		}
		if err := w.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(w, e.body); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// unpacked is the names and contents of a bundle, which has nothing but files.
func unpacked(t *testing.T, bundle []byte) map[string]string {
	t.Helper()
	gz, err := gzip.NewReader(bytes.NewReader(bundle))
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for tr := tar.NewReader(gz); ; {
		h, err := tr.Next()
		if err == io.EOF {
			return got
		}
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(tr)
		if err != nil || h.Typeflag != tar.TypeReg {
			t.Fatalf("%s: kind %c, %v", h.Name, h.Typeflag, err)
		}
		got[h.Name] = string(b)
	}
}

func keepOf(t *testing.T, stream []byte, secrets ...secretValue) (*keepFiles, error) {
	t.Helper()
	spool, err := os.CreateTemp(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { spool.Close() })
	k := &keepFiles{dir: "dist", spool: spool, secrets: secrets}
	if err := k.read(bytes.NewReader(stream)); err != nil {
		return k, err
	}
	return k, k.complete()
}

func TestSiteKeepsFilesOnly(t *testing.T) {
	long := strings.Repeat("ä/", 120) + "a.txt"
	k, err := keepOf(t, siteTar(t,
		siteEntry{name: "./", kind: tar.TypeDir},
		siteEntry{name: "./index.html", body: "home"},
		siteEntry{name: "./.env", body: "KEY=1"},
		siteEntry{name: "./.env.example", body: "KEY="},
		siteEntry{name: "./sub/.env.local", body: "KEY=1"},
		siteEntry{name: "./env.txt", kind: tar.TypeLink, link: "./.env"},
		siteEntry{name: "./again.html", kind: tar.TypeLink, link: "./index.html"},
		siteEntry{name: "./.git/config", body: "x"},
		siteEntry{name: "./.git/HEAD", body: "x"},
		siteEntry{name: "./a/node_modules/x/y.js", body: "x"},
		siteEntry{name: "./Caddyfile", body: ":80"},
		siteEntry{name: "./docs/Caddyfile", body: "an example"},
		siteEntry{name: "./passwd", kind: tar.TypeSymlink, link: "/etc/passwd"},
		siteEntry{name: "./pipe", kind: tar.TypeFifo},
		siteEntry{name: "./" + long, body: "deep"},
		siteEntry{name: "./empty"},
	))
	if err != nil {
		t.Fatal(err)
	}
	bundle, err := os.Create(filepath.Join(t.TempDir(), "b"))
	if err != nil {
		t.Fatal(err)
	}
	defer bundle.Close()
	size, err := k.pack(context.Background(), bundle)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(bundle.Name())
	if int64(len(b)) != size {
		t.Errorf("says %d bytes, wrote %d", size, len(b))
	}
	got := unpacked(t, b)
	want := map[string]string{"index.html": "home", "again.html": "home", ".env.example": "KEY=", "docs/Caddyfile": "an example", long: "deep", "empty": ""}
	if len(got) != len(want) {
		t.Errorf("kept %q", got)
	}
	for name, body := range want {
		if have, ok := got[name]; !ok || have != body {
			t.Errorf("%s: %q, there: %v", cutText(name, 40), have, ok)
		}
	}
	for _, name := range []string{`".env"`, `"sub/.env.local"`, `"env.txt"`, `".git"`, `"a/node_modules"`, `"Caddyfile"`, `"passwd"`, `"pipe"`} {
		if strings.Count(k.report(), name+" (") != 1 {
			t.Errorf("the log does not say once that %s is left out: %s", name, k.report())
		}
	}
}

func TestSiteRefusesAFolder(t *testing.T) {
	index := siteEntry{name: "index.html", body: "x"}
	big := strings.Repeat("0", siteMaxFileBytes)
	many := []siteEntry{index}
	for i := range siteMaxFiles {
		many = append(many, siteEntry{name: "f" + strings.Repeat("0", i%7) + "/" + time.Duration(i).String()})
	}
	secrets := siteSecrets(buildEnv{Vars: map[string]string{"KEY": "made-up-value", "PIN": "1234567", "API": "public-value"}, Secrets: []string{"KEY", "PIN"}}, "made-up-token")
	for _, c := range []struct {
		name, says string
		files      []siteEntry
	}{
		{"a site", "", []siteEntry{index}},
		{"nothing", "is empty after the build", nil},
		{"nothing but what is left out", `is empty after the build. Left out: ".env"`, []siteEntry{{name: ".env"}}},
		{"no index.html", "there is no index.html at the top", []siteEntry{{name: "sub/index.html"}}},
		{"an index.html that is a link", "there is no index.html at the top", []siteEntry{{name: "a"}, {name: "index.html", kind: tar.TypeSymlink, link: "a"}}},
		{"a file at the limit", "", []siteEntry{index, {name: "big", body: big}}},
		{"a file over it", `"big" is larger than 50 MiB`, []siteEntry{index, {name: "big", body: big + "0"}}},
		{"files over the limit together, by one file's names", "add up to more than 250 MiB", []siteEntry{index, {name: "a", body: big}, {name: "b", kind: tar.TypeLink, link: "a"}, {name: "c", kind: tar.TypeLink, link: "a"}, {name: "d", kind: tar.TypeLink, link: "a"}, {name: "e", kind: tar.TypeLink, link: "a"}}},
		{"too many files", "more than 10000 files", many},
		{"a secret variable", `"a/app.js" contains the value of the build variable KEY, which is marked secret. If it may be public, save it as a plain build variable`, []siteEntry{index, {name: "a/app.js", body: big[:1<<20] + "made-up-value" + "0"}}},
		{"the repository's token", `"x" contains the token of the repository`, []siteEntry{index, {name: "x", body: "made-up-token"}}},
		{"a secret as a name", `the name of a file in "dist" contains the value of the build variable KEY`, []siteEntry{index, {name: "made-up-value.js"}}},
		{"a plain variable, and a secret too short to look for", "", []siteEntry{index, {name: "x", body: "public-value 1234567"}}},
	} {
		_, err := keepOf(t, siteTar(t, c.files...), secrets...)
		if c.says == "" {
			if err != nil {
				t.Errorf("%s: %v", c.name, err)
			}
			continue
		}
		if err == nil || !strings.HasPrefix(err.Error(), siteRefused) || !strings.Contains(err.Error(), c.says) || strings.Contains(err.Error(), "made-up") {
			t.Errorf("%s: %v", c.name, err)
		} else if !isTenantBuildInputFault("template.build_from_git", err.Error(), nil) {
			t.Errorf("%s: it would page us", c.name)
		}
	}
}

// A folder that is not read to its end is refused, wherever it was cut.
func TestSiteReadLimit(t *testing.T) {
	stream := siteTar(t, siteEntry{name: "index.html", body: "x"}, siteEntry{name: "a.js", body: "x"})
	defer func(was int64) { siteMaxRead = was }(siteMaxRead)
	for siteMaxRead = 512; siteMaxRead <= 2048; siteMaxRead += 256 {
		if _, err := keepOf(t, stream); err == nil || !strings.Contains(err.Error(), "too large to read") {
			t.Errorf("cut at %d: %v", siteMaxRead, err)
		}
	}
}

// manyEntries is a tar stream of n headers, each with a name of its own and no content.
type manyEntries struct {
	n, at int
	block []byte
	left  []byte
}

func newManyEntries(t *testing.T, kind byte, name, link string, n int) *manyEntries {
	block := siteTar(t, siteEntry{name: strings.Replace(name, "#", strings.Repeat("0", 8)+strings.Repeat("9", 8), 1), kind: kind, link: link})[:512]
	return &manyEntries{n: n, block: block}
}

func (m *manyEntries) Read(p []byte) (int, error) {
	if len(m.left) == 0 {
		if m.at == m.n {
			return 0, io.EOF
		}
		// The digits, and what each lacks to 9: the header's checksum stays what it is.
		i := bytes.Index(m.block, []byte("d/")) + 2
		for d, v := 7, m.at; d >= 0; d, v = d-1, v/10 {
			m.block[i+d], m.block[i+8+d] = byte('0'+v%10), byte('9'-v%10)
		}
		m.at++
		m.left = m.block
	}
	n := copy(p, m.left)
	m.left = m.left[n:]
	return n, nil
}

// What is left out is the tenant's to choose, and can be millions of names. The agent is
// one process for the whole host: it holds nothing of them, and is done with them soon.
func TestSiteOfMillionsOfEntries(t *testing.T) {
	each := 500_000
	if raceEnabled { // the detector makes tar's own reader ten times as slow
		each = 50_000
	}
	index := siteTar(t, siteEntry{name: "index.html", body: "x"})[:1024]
	var streams []io.Reader
	streams = append(streams, bytes.NewReader(index))
	for _, e := range []struct {
		kind       byte
		name, link string
	}{
		{tar.TypeSymlink, "d/#", "/etc/passwd"},
		{tar.TypeLink, "d/#", "nothing"},
		{tar.TypeDir, "d/#/", ""},
		{tar.TypeFifo, "d/#", ""},
		{0, "d/#/.env", ""},
		{0, "d/#/node_modules/x", ""},
	} {
		streams = append(streams, newManyEntries(t, e.kind, e.name, e.link, each))
	}
	streams = append(streams, bytes.NewReader(make([]byte, 1024)))
	spool, err := os.CreateTemp(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer spool.Close()
	k := &keepFiles{dir: "dist", spool: spool}
	held := func() uint64 {
		var m runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&m)
		return m.HeapAlloc
	}
	before := held()
	began := time.Now()
	if err := k.read(io.MultiReader(streams...)); err != nil {
		t.Fatal(err)
	}
	took, after := time.Since(began), held()
	if err := k.complete(); err != nil {
		t.Fatal(err)
	}
	if k.leftAll != 5*each || !strings.Contains(k.report(), fmt.Sprintf(" and %d more", 5*each-20)) || len(k.report()) > 4096 {
		t.Errorf("%d left out: %s", k.leftAll, k.report())
	}
	if after > before+4<<20 {
		t.Errorf("holds %d KiB of it", (after-before)>>10)
	}
	if took > time.Minute {
		t.Errorf("took %s", took)
	}
	t.Logf("%d entries in %s", 6*each, took)
	runtime.KeepAlive(k)
}

func TestSiteLongName(t *testing.T) {
	index := siteEntry{name: "index.html", body: "x"}
	long := strings.Repeat("a", 1<<19)
	if _, err := keepOf(t, siteTar(t, index, siteEntry{name: long})); err == nil || !strings.Contains(err.Error(), "limited to 1024 bytes") || len(err.Error()) > 300 {
		t.Error("a name of half a megabyte is kept, or said")
	}
	k, err := keepOf(t, siteTar(t, index, siteEntry{name: "node_modules/" + long}, siteEntry{name: long, kind: tar.TypeSymlink, link: "x"}))
	if err != nil || len(k.report()) > 400 {
		t.Errorf("one that is left out: %v", err)
	}
}

// A newer control plane and an older agent: that one refuses the path, whatever is behind it.
func TestSiteFolderFence(t *testing.T) {
	for _, subdir := range []string{"", "web", strings.Repeat("a/", 100)} {
		for _, rest := range []string{"", "Dockerfile", railpackFence} {
			if p, err := resolveBuildPath(t.TempDir(), filepath.Join(subdir, siteFolderFence+rest), "dockerfile"); err == nil {
				t.Errorf("%q from %q is %s", rest, subdir, p)
			}
		}
	}
	for _, c := range []struct{ dir, dockerfile, rootless, says string }{
		{"dist", siteFolderFence + "web/Dockerfile", "1", ""},
		{"", "web/Dockerfile", "1", ""},
		{"", "web/Dockerfile", "", ""},
		{"dist", "web/Dockerfile", "1", "behind the fence"},
		{"", siteFolderFence + "web/Dockerfile", "1", "must name it"},
		{"dist", siteFolderFence, "", "this host cannot keep a folder"},
	} {
		t.Setenv(buildRootlessEnv, c.rootless)
		s, df, err := startSiteFolder(c.dir, "cmd_1", c.dockerfile)
		if c.says != "" {
			if err == nil || !strings.Contains(err.Error(), c.says) {
				t.Errorf("%+v: %v", c, err)
			}
			continue
		}
		if err != nil || df != "web/Dockerfile" || (s != nil) != (c.dir != "") {
			t.Errorf("%+v: %v, %q, %v", c, s, df, err)
		}
	}

	t.Setenv(buildRootlessEnv, "")
	if _, _, err := startSiteFolder("dist", "cmd_1", siteFolderFence); err == nil || siteFolderCapability() != 0 {
		t.Errorf("on a host that builds as root: %v, siteFolderV %d", err, siteFolderCapability())
	}
	t.Setenv("PT_BUILD_VM", "1")
	if s, _, err := startSiteFolder("dist", "cmd_1", siteFolderFence); err != nil || s == nil || siteFolderCapability() != siteFolderWireVersion {
		t.Errorf("on a host that builds in VMs: %v, siteFolderV %d", err, siteFolderCapability())
	}
}

func TestSiteWithRailpack(t *testing.T) {
	env := buildEnv{Vars: map[string]string{"A": "1", "RAILPACK_NO_SPA": ""}, Key: "k", Secrets: []string{"A"}}
	got := siteRailpackEnv(env)
	if got.Vars["RAILPACK_NO_SPA"] != "1" || got.Vars["A"] != "1" || got.Key != "k" || env.Vars["RAILPACK_NO_SPA"] != "" {
		t.Errorf("%v, from %v", got, env)
	}
	if got := siteRailpackEnv(buildEnv{}); got.Vars["RAILPACK_NO_SPA"] != "1" {
		t.Errorf("without variables: %v", got)
	}
	if args := railpackPlanArgs("n", "/r", "/p", "/e", "/src", nil, true); slices.Contains(args, "--error-missing-start") || args[len(args)-1] != "/src" {
		t.Errorf("plans with %q", args)
	}
}

// siteHost is a host that builds, with a podman that only says what it was asked and gives
// out the folder it is told to, and a control plane and a storage.
type siteHost struct {
	mu          sync.Mutex
	folder      string // the tar podman cp gives, and with .top that of the work folder
	noFolder    string // what it says instead (NAME: the container), when there is none
	noTop       string // the same of the work folder
	stall       string // the podman command that does not end by itself; .pid is then there
	ran         string
	asked       []map[string]any
	answers     []int // of the control plane, then 200
	puts        []int // of the storage, then 200
	got         [][]byte
	said        strings.Builder // to the control plane, all of it
	completions chan map[string]any
	onPut       func()
	repo        string
	ownStore    bool
}

const madeUpRight = "made-up-right-to-write"

func newSiteHost(t *testing.T) *siteHost {
	oldURL, oldHost, oldRoot := cpURL, hostID, dataRoot
	t.Cleanup(func() { cpURL, hostID, dataRoot = oldURL, oldHost, oldRoot })
	hostID, dataRoot = "host_t", t.TempDir()
	every, wait, put, root := buildAskEvery, buildAskWait, sitePutEvery, rootlessWorkRoot
	t.Cleanup(func() { buildAskEvery, buildAskWait, sitePutEvery, rootlessWorkRoot = every, wait, put, root })
	rootlessWorkRoot = t.TempDir()
	buildAskEvery, buildAskWait, sitePutEvery = 20*time.Millisecond, 2*time.Second, time.Millisecond
	registriesOnce.Do(func() {}) // it would write to this machine's /etc
	recordChowns(t)
	withBuildCacheDirs(t)
	withBuildSlice(t, false)
	t.Setenv(buildRootlessEnv, "1")
	t.Setenv("HOME", t.TempDir())
	d := launcherDir(t)
	h := &siteHost{folder: filepath.Join(d, "folder"), noFolder: filepath.Join(d, "none"), noTop: filepath.Join(d, "notop"), stall: filepath.Join(d, "stall"), ran: filepath.Join(d, "ran"), completions: make(chan map[string]any, 1), repo: t.TempDir()}
	script := `echo "$*" >> '` + h.ran + `'
if [ -e '` + h.stall + `' ]; then case " $* " in *" $(cat '` + h.stall + `') "*) echo $$ > '` + h.stall + `.pid'; sleep 60; exit 1;; esac; fi
fails() { [ -e "$1" ] || return 0; for a; do case "$a" in pt-site-*) sed "s/NAME/${a%%:*}/" "$1" >&2;; esac; done; exit 125; }
case " $* " in
  *" cp "*":./. - "*) fails '` + h.noTop + `' "$@"; cat '` + h.folder + `.top' ;;
  *" cp "*) fails '` + h.noFolder + `' "$@"; cat '` + h.folder + `' ;;
esac
`
	if err := os.WriteFile(filepath.Join(d, "pt-builder-podman.sh"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "template-from-docker.sh"), []byte("echo MADE A TEMPLATE >> '"+h.ran+"'\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "sudo"), []byte("#!/bin/sh\nexec \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	if out, err := exec.Command("sh", "-c", `cd "$1" && git init -q && echo FROM scratch > Dockerfile && git add -A && git -c user.name=t -c user.email=t@t.invalid commit -qm x`, "sh", h.repo).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	next := func(from *[]int) int {
		if len(*from) == 0 {
			return 200
		}
		first := (*from)[0]
		*from = (*from)[1:]
		return first
	}
	var store *httptest.Server
	store = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		h.mu.Lock()
		status, on := next(&h.puts), h.onPut
		if r.Method == "PUT" && r.ContentLength == int64(len(b)) && r.URL.Query().Get("sig") == madeUpRight {
			h.got = append(h.got, b)
		}
		h.mu.Unlock()
		if on != nil {
			on()
		}
		if status == 307 {
			w.Header().Set("Location", store.URL+"/elsewhere?sig="+madeUpRight)
		}
		w.WriteHeader(status)
	}))
	t.Cleanup(store.Close)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		h.mu.Lock()
		defer h.mu.Unlock()
		h.said.Write(b)
		var body map[string]any
		_ = json.Unmarshal(b, &body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/commands/complete"):
			h.completions <- body
		case r.URL.Path == "/internal/hosts/host_t/build-folder":
			h.asked = append(h.asked, body)
			status := next(&h.answers)
			w.WriteHeader(status)
			if status == 409 {
				_, _ = w.Write([]byte(`{"error":"this build is over"}`))
			} else if status == 200 {
				_ = json.NewEncoder(w).Encode(map[string]string{"url": store.URL + "/bundle?sig=" + madeUpRight})
			}
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(cp.Close)
	cpURL = cp.URL
	return h
}

// build is one command from its arrival to what the control plane is told of it.
func (h *siteHost) build(t *testing.T, dir string, stream []byte) (completed map[string]any, says string) {
	t.Helper()
	h.asked, h.got = nil, nil
	_ = os.Remove(h.ran)
	if err := os.WriteFile(h.folder, stream, 0o644); err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{"templateId": "tpl_site", "templateName": "site", "repo": h.repo, "dockerfile": siteFolderFence, "staticDir": dir,
		"buildEnv": map[string]string{"KEY": "made-up-value"}, "buildEnvKey": strings.Repeat("a", 32), "buildSecrets": []string{"KEY"}}
	if h.ownStore {
		payload["store"], payload["dockerfile"] = ownStore, ownStoreFence+siteFolderFence
	}
	if dir == "" {
		payload["dockerfile"] = ""
		delete(payload, "staticDir")
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	handle(context.Background(), hostCommand{ID: "cmd_1", Op: "template.build_from_git", Payload: raw})
	select {
	case completed = <-h.completions:
	case <-time.After(20 * time.Second):
		t.Fatal("the command did not end")
	}
	says, _ = completed["errorMessage"].(string)
	return completed, says
}

func (h *siteHost) podman() string { b, _ := os.ReadFile(h.ran); return string(b) }

func TestSiteBuild(t *testing.T) {
	h := newSiteHost(t)
	site := siteTar(t, siteEntry{name: "./index.html", body: "home"}, siteEntry{name: "./.env", body: "x"})

	t.Run("goes to the one address, and nothing is made of the rest", func(t *testing.T) {
		done, says := h.build(t, "dist", site)
		if says != "" || done["status"] != "done" {
			t.Fatalf("%v", done)
		}
		if len(h.got) != 1 || len(unpacked(t, h.got[0])) != 1 || unpacked(t, h.got[0])["index.html"] != "home" {
			t.Fatalf("%d uploads", len(h.got))
		}
		if len(h.asked) != 1 || h.asked[0]["commandId"] != "cmd_1" || h.asked[0]["size"] != float64(len(h.got[0])) {
			t.Errorf("asked %v, for %d bytes", h.asked, len(h.got[0]))
		}
		result, _ := done["result"].(map[string]any)
		if logs, _ := result["buildLogs"].(string); result["rootfsPath"] != nil || !strings.Contains(logs, `1 files, 0.0 MiB, from "dist". Left out: ".env"`) {
			t.Errorf("the control plane is told %v", result)
		}
		ran := h.podman()
		if !strings.Contains(ran, "create --name pt-site-") || !strings.Contains(ran, ":dist/. -") || !strings.Contains(ran, "rm -f --ignore pt-site-") || strings.Contains(ran, "TEMPLATE") {
			t.Errorf("podman ran %s", ran)
		}
		if left, _ := filepath.Glob(filepath.Join(rootlessWorkRoot, "aec-git-*")); len(left) != 0 {
			t.Errorf("left %q", left)
		}
	})
	t.Run("without a folder it is a template's, as before", func(t *testing.T) {
		if _, says := h.build(t, "", site); says == "" || len(h.asked) != 0 || !strings.Contains(h.podman(), "MADE A TEMPLATE") || strings.Contains(h.podman(), " cp ") {
			t.Errorf("%q, asked %v, podman ran %s", says, h.asked, h.podman())
		}
	})
	missing := func(t *testing.T, at, says string) {
		if err := os.WriteFile(at, []byte(says+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.Remove(at) })
	}
	const none = `Error: "%s/." could not be found on container NAME: no such file or directory`
	t.Run("a folder that is not there", func(t *testing.T) {
		missing(t, h.noFolder, "a warning\n"+fmt.Sprintf(none, "dist"))
		if err := os.WriteFile(h.folder+".top", siteTar(t, siteEntry{name: "./build/index.html"}, siteEntry{name: "./build/a.js"}, siteEntry{name: "./src/x.ts"}), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, says := h.build(t, "dist", site); says != siteRefused+`there is no folder "dist" in the build. Its work folder has: "build", "src"` || len(h.asked) != 0 {
			t.Errorf("%s", says)
		}
		var many []siteEntry
		for i := range 30 {
			many = append(many, siteEntry{name: fmt.Sprintf("./f%02d", i)})
		}
		if err := os.WriteFile(h.folder+".top", siteTar(t, many...), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, says := h.build(t, "dist", site); !strings.HasSuffix(says, `"f18", "f19"`) {
			t.Errorf("%s", says)
		}
		missing(t, h.noTop, fmt.Sprintf(none, "."))
		if _, says := h.build(t, "dist", site); says != siteRefused+`there is no folder "dist" in the build.` {
			t.Errorf("no work folder: %s", says)
		}
		missing(t, h.noTop, "Error: the machine is on fire")
		if _, says := h.build(t, "dist", site); strings.HasPrefix(says, siteRefused) || !strings.Contains(says, "on fire") {
			t.Errorf("a listing that fails: %s", says)
		}
	})
	t.Run("podman fails", func(t *testing.T) {
		for _, why := range []string{
			"Error: the machine is on fire",
			"Error: statfs /var/lib/containers: no such file or directory",
			"Error: open /etc/containers/storage.conf: not a directory",
			`Error: "dist/." could not be found on container NAME: mount overlay: no such file or directory`,
			fmt.Sprintf(none, "other"),
		} {
			missing(t, h.noFolder, why)
			if _, says := h.build(t, "dist", site); strings.HasPrefix(says, siteRefused) || !strings.Contains(says, "exit status 125") || len(h.asked) != 0 {
				t.Errorf("%s: %s", why, says)
			}
		}
	})
	t.Run("more than an upload may be, packed", func(t *testing.T) {
		defer func(was int64) { siteMaxPacked = was }(siteMaxPacked)
		siteMaxPacked = 100
		if _, says := h.build(t, "dist", site); !strings.HasPrefix(says, siteRefused) || !strings.Contains(says, "packed") || len(h.asked) != 0 {
			t.Errorf("%s", says)
		}
	})
	t.Run("a stream that ends early", func(t *testing.T) {
		if _, says := h.build(t, "dist", siteTar(t, siteEntry{name: "index.html", body: strings.Repeat("x", 2000)})[:1000]); strings.HasPrefix(says, siteRefused) || !strings.Contains(says, "unexpected EOF") || len(h.asked) != 0 {
			t.Errorf("%s", says)
		}
	})
	t.Run("a secret in it: no address is asked for", func(t *testing.T) {
		_, says := h.build(t, "dist", siteTar(t, siteEntry{name: "index.html", body: "made-up-value"}))
		if !strings.HasPrefix(says, siteRefused) || !strings.Contains(says, "build variable KEY") || len(h.asked) != 0 {
			t.Errorf("%s, asked %v", says, h.asked)
		}
	})
	t.Run("the control plane is being updated, the storage is slow", func(t *testing.T) {
		h.answers, h.puts = []int{404, 502}, []int{503, 429}
		if _, says := h.build(t, "dist", site); says != "" || len(h.asked) != 3 || len(h.got) != 3 || !bytes.Equal(h.got[0], h.got[2]) {
			t.Errorf("%q, asked %d times, %d uploads", says, len(h.asked), len(h.got))
		}
	})
	t.Run("refused", func(t *testing.T) {
		h.answers = []int{409}
		if _, says := h.build(t, "dist", site); !strings.HasSuffix(says, "this build is over") || len(h.asked) != 1 || len(h.got) != 0 {
			t.Errorf("%q, asked %d times", says, len(h.asked))
		}
	})
	for status, tries := range map[int]int{403: 1, 307: 1, 500: 4} {
		h.puts = slices.Repeat([]int{status}, tries)
		if _, says := h.build(t, "dist", site); !strings.Contains(says, "the storage answered") || len(h.got) != tries || strings.HasPrefix(says, siteRefused) {
			t.Errorf("%d: %q after %d tries", status, says, len(h.got))
		}
		h.puts = nil
	}
	t.Run("a slow upload: the control plane hears that it goes on", func(t *testing.T) {
		defer func(was time.Duration) { buildHeartbeatInterval = was }(buildHeartbeatInterval)
		buildHeartbeatInterval = 20 * time.Millisecond
		beats := func() int { h.mu.Lock(); defer h.mu.Unlock(); return strings.Count(h.said.String(), `"chunk":""`) }
		before, during := beats(), 0
		h.onPut = func() { time.Sleep(300 * time.Millisecond); during = beats() }
		defer func() { h.onPut = nil }()
		if _, says := h.build(t, "dist", site); says != "" || during-before < 3 {
			t.Errorf("%q, heard %d times", says, during-before)
		}
	})
	t.Run("cancelled while it uploads", func(t *testing.T) {
		h.puts, h.onPut = []int{500, 500, 500, 500}, func() { cancelTemplateBuild("tpl_site") }
		defer func() { h.puts, h.onPut = nil, nil }()
		if _, says := h.build(t, "dist", site); !strings.Contains(says, context.Canceled.Error()) || len(h.got) != 1 {
			t.Errorf("%q after %d tries", says, len(h.got))
		}
	})
	if said := h.said.String(); strings.Contains(said, madeUpRight) || strings.Contains(said, "made-up-value") {
		t.Error("the control plane was told the address or a secret, which are for no log")
	}
}

// However a build ends while podman does not, it ends soon: its slot is free, what it ran
// is gone, and so is what it made, in the shared store and in one of its own.
func TestSiteBuildStops(t *testing.T) {
	for _, own := range []bool{false, true} {
		for _, at := range []string{"create", "cp"} {
			for _, by := range []string{"a cancel", "the time limit"} {
				t.Run(fmt.Sprintf("%s ends %s, own store %v", by, at, own), func(t *testing.T) {
					h := newSiteHost(t)
					h.ownStore = own
					if own {
						withOwnStores(t)
					}
					if err := os.WriteFile(h.stall, []byte(at), 0o644); err != nil {
						t.Fatal(err)
					}
					want := context.Canceled.Error()
					if by == "a cancel" {
						go func() {
							for i := 0; i < 1000 && !there(h.stall+".pid"); i++ {
								time.Sleep(10 * time.Millisecond)
							}
							cancelTemplateBuild("tpl_site")
						}()
					} else {
						defer func(was time.Duration) { siteMaxTime = was }(siteMaxTime)
						siteMaxTime, want = 2*time.Second, context.DeadlineExceeded.Error()
					}
					_, says := h.build(t, "dist", nil)
					if !strings.Contains(says, want) || len(h.asked) != 0 {
						t.Errorf("%q, asked %v", says, h.asked)
					}
					pid, err := os.ReadFile(h.stall + ".pid")
					if err != nil {
						t.Fatal(err)
					}
					if n, _ := strconv.Atoi(strings.TrimSpace(string(pid))); syscall.Kill(n, 0) == nil {
						t.Errorf("podman %s still runs", at)
					}
					if len(buildGate) != 0 {
						t.Errorf("%d slots are taken", len(buildGate))
					}
					if own {
						stores, _ := os.ReadDir(buildStoresDir())
						mounts, _ := os.ReadDir(buildStoreMounts)
						if len(stores)+len(mounts) != 0 || !strings.Contains(h.podman(), "--store r-") {
							t.Errorf("left %v, %v; podman ran %s", stores, mounts, h.podman())
						}
					} else if !strings.Contains(h.podman(), "rm -f --ignore pt-site-") {
						t.Errorf("podman ran %s", h.podman())
					}
				})
			}
		}
	}
}

// withOwnStores is a host that can give a build its own store, of which nothing is mounted.
func withOwnStores(t *testing.T) {
	free, root := int64(500), dataRoot
	path := os.Getenv("PATH")
	withStores(t, &free)
	dataRoot = root
	t.Setenv("PATH", path)
	conf := ownStoreConf
	t.Cleanup(func() { ownStoreConf = conf })
	bin := t.TempDir()
	ownStoreConf = filepath.Join(bin, "conf")
	for tool, does := range map[string]string{"conf": "", "fallocate": `: > "$3"`, "mkfs.ext4": "", "mount": "", "umount": "",
		"systemd-run": `while [ "$1" != -- ]; do shift; done; shift; exec "$@"`} {
		if err := os.WriteFile(filepath.Join(bin, tool), []byte("#!/bin/sh\n"+does+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+":"+path)
}

// What the control plane refuses is refused here first, in the same words: it reads this list too.
func TestSiteLimits(t *testing.T) {
	raw, err := os.ReadFile("testdata/site-limits.json")
	if err != nil {
		t.Fatal(err)
	}
	var is struct {
		MaxFiles, MaxFileBytes, MaxBytes, MaxPackedBytes int64
		Names                                            []struct {
			Files []string
			Times int
			Says  string
		}
	}
	if err := json.Unmarshal(raw, &is); err != nil || len(is.Names) == 0 {
		t.Fatal(err)
	}
	if is.MaxFiles != siteMaxFiles || is.MaxFileBytes != siteMaxFileBytes || is.MaxBytes != siteMaxBytes || is.MaxPackedBytes != siteMaxPacked {
		t.Errorf("the limits are %+v", is)
	}
	for _, c := range is.Names {
		entries := []siteEntry{{name: "index.html"}}
		for _, f := range c.Files {
			entries = append(entries, siteEntry{name: strings.Repeat(f, max(c.Times, 1))})
		}
		k, err := keepOf(t, siteTar(t, entries...))
		if c.Says == "" {
			if err != nil || len(k.files) != len(entries) {
				t.Errorf("%.80q: %v", c.Files, err)
			}
			continue
		}
		if err == nil || !strings.HasPrefix(err.Error(), siteRefused) || !strings.Contains(err.Error(), c.Says) {
			t.Errorf("%.80q: %v", c.Files, err)
		}
	}
	if _, err := keepOf(t, siteTar(t, siteEntry{name: "index.html"}, siteEntry{name: "a\xffb"})); err == nil || !strings.HasPrefix(err.Error(), siteRefused) {
		t.Errorf("a name that is not UTF-8: %v", err)
	}
}

// A cut stream is not a whole one, wherever it is cut.
func TestSiteCutStream(t *testing.T) {
	whole := siteTar(t, siteEntry{name: "index.html", body: "x"}, siteEntry{name: "b", body: "y"})
	if len(whole) != 6*512 {
		t.Fatal(len(whole))
	}
	for blocks := range 6 {
		if _, err := keepOf(t, whole[:blocks*512]); !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Errorf("after %d of 6 blocks: %v", blocks, err)
		}
	}
	if _, err := keepOf(t, whole); err != nil {
		t.Error(err)
	}
}

// The first thing that went wrong is what is said of it.
func TestStreamBuildSays(t *testing.T) {
	withBuildSlice(t, false)
	d := t.TempDir()
	at := func(name string, b []byte) string {
		p := filepath.Join(d, name)
		if err := os.WriteFile(p, b, 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	big := siteTar(t, siteEntry{name: "index.html", body: strings.Repeat("x", 4<<20)}, siteEntry{name: "b", body: strings.Repeat("y", 4<<20)})
	whole, cut := at("whole", big), at("cut", big[:5<<20])
	full, err := os.OpenFile("/dev/full", os.O_WRONLY, 0)
	if err != nil {
		t.Skip(err)
	}
	defer full.Close()
	spool, err := os.CreateTemp(d, "")
	if err != nil {
		t.Fatal(err)
	}
	defer spool.Close()
	for _, c := range []struct {
		name, script, says string
		spool              *os.File
		is                 error
	}{
		{"the disk is full while podman goes on", "cat " + whole + "; sleep 60", "no space left on device", full, syscall.ENOSPC},
		{"podman fails in the middle", "cat " + cut + "; echo broken >&2; exit 125", "exit status 125", spool, nil},
		{"podman fails after a whole archive", "cat " + whole + "; echo broken >&2; exit 125", "exit status 125", spool, nil},
		{"podman says nothing of a cut stream", "cat " + cut, "unexpected EOF", spool, io.ErrUnexpectedEOF},
	} {
		began := time.Now()
		k := &keepFiles{dir: "dist", spool: c.spool}
		said, err := streamBuild(context.Background(), "tpl_s", lowPrioBuildCommand("sh", "-c", c.script), k.read)
		if err == nil || !strings.Contains(err.Error(), c.says) || c.is != nil && !errors.Is(err, c.is) || strings.Contains(c.script, "broken") != strings.Contains(said, "broken") {
			t.Errorf("%s: %v, stderr %q", c.name, err, said)
		}
		if time.Since(began) > 20*time.Second {
			t.Errorf("%s: took %s", c.name, time.Since(began))
		}
	}
	// It is then the limit of the build's store that is named.
	if err := (&buildStore{"r-1-1"}).explain(fmt.Errorf("site folder: %w", syscall.ENOSPC), ""); !strings.Contains(err.Error(), "ran out of disk space") {
		t.Error(err)
	}
}

// The real podman: what keep takes out of images. Needs podman and a launcher for it next
// to PT_TEMPLATE_BUILDER, and no network:
//
//	PT_SITE_E2E=1 PT_BUILD_ROOTLESS=1 go test ./cmd/host-agent -run TestSiteFolderE2E -v
func TestSiteFolderE2E(t *testing.T) {
	if os.Getenv("PT_SITE_E2E") != "1" {
		t.Skip("needs podman: PT_SITE_E2E=1 (see the comment)")
	}
	launcher, err := rootlessLauncher()
	if err != nil {
		t.Fatal(err)
	}
	h := newSiteHost(t)
	t.Setenv("PT_TEMPLATE_BUILDER", filepath.Join(filepath.Dir(launcher), "template-from-docker.sh"))
	podman := func(args ...string) string {
		out, err := railpackPodman(launcher, args...)
		if err != nil {
			t.Fatalf("podman %q: %v: %s", args, err, out)
		}
		return out
	}
	const secret = "made-up-value"
	files := siteTar(t,
		siteEntry{name: "app/dist/index.html", body: "home"},
		siteEntry{name: "app/dist/a.js", body: strings.Repeat("a", 3<<20)},
		siteEntry{name: "app/dist/b.js", kind: tar.TypeLink, link: "app/dist/a.js"},
		siteEntry{name: "app/dist/hosts", kind: tar.TypeSymlink, link: "/etc/passwd"},
		siteEntry{name: "app/dist/.env", body: "x"},
		siteEntry{name: "app/leak/index.html", body: secret},
		siteEntry{name: "app/file", body: "x"},
		siteEntry{name: "app/out", kind: tar.TypeSymlink, link: "../../../../etc"},
		siteEntry{name: "app/here", kind: tar.TypeSymlink, link: "/app/dist"},
		siteEntry{name: "etc/index.html", body: "the image's"},
	)
	layer := filepath.Join(t.TempDir(), "layer.tar")
	if err := os.WriteFile(layer, files, 0o644); err != nil {
		t.Fatal(err)
	}
	const tag = "localhost/pt-site-e2e:1"
	podman("import", "--change", "WORKDIR /app", "--change", "VOLUME /app/dist", layer, tag)
	t.Cleanup(func() { podman("rmi", "-f", tag) })
	for _, c := range []struct {
		dir, says string
		files     int
	}{
		{"dist", "", 3},
		{"/app/dist/", "", 3},
		{"here", "", 3},
		{"out", "", 1},
		{"dost", `there is no folder "dost" in the build. Its work folder has: "`, 0},
		{"file", `there is no index.html at the top of "file"`, 0},
		{"leak", "contains the value of the build variable KEY", 0},
		{".", `"leak/index.html" contains`, 0},
	} {
		h.got = nil
		s := &siteFolder{dir: c.dir, commandID: "cmd_1"}
		logs, err := s.keep(context.Background(), "tpl_e2e", tag, t.TempDir(), nil, siteSecrets(buildEnv{Vars: map[string]string{"KEY": secret}, Secrets: []string{"KEY"}}, ""), nil)
		t.Logf("%s: %v%s", c.dir, err, logs)
		if c.says != "" {
			if err == nil || !strings.HasPrefix(err.Error(), siteRefused) || !strings.Contains(err.Error(), c.says) {
				t.Errorf("%s: %v", c.dir, err)
			}
			continue
		}
		if err != nil || len(h.got) != 1 {
			t.Errorf("%s: %v, %d uploads", c.dir, err, len(h.got))
			continue
		}
		got := unpacked(t, h.got[0])
		if len(got) != c.files || got["a.js"] != got["b.js"] || (c.dir == "out") != (got["index.html"] == "the image's") {
			t.Errorf("%s: %d files", c.dir, len(got))
		}
	}
	// An agent that died in between leaves the container, which the next one's sweep finds.
	podman("create", "--name", "pt-site-e2e-left", "--label", railpackLabel, "--pull=never", "--image-volume=ignore", tag, "/none")
	railpackSweep(launcher)
	if left := podman("ps", "-aq", "--external", "--filter", "label="+railpackLabel); left != "" {
		t.Errorf("left containers %s", left)
	}
	if left := podman("volume", "ls", "-q"); left != "" {
		t.Errorf("left volumes %s", left)
	}
}

// A cancel ends a copy that does not end by itself.
func TestStreamBuildEnds(t *testing.T) {
	withBuildSlice(t, false)
	for name, end := range map[string]func(context.CancelFunc) func(io.Reader) error{
		"by a cancel": func(cancel context.CancelFunc) func(io.Reader) error {
			return func(r io.Reader) error { cancel(); _, err := io.Copy(io.Discard, r); return err }
		},
		"by its reader": func(context.CancelFunc) func(io.Reader) error {
			return func(io.Reader) error { return errors.New(siteRefused + "enough") }
		},
	} {
		ctx, cancel := context.WithCancel(context.Background())
		began := time.Now()
		_, err := streamBuild(ctx, "tpl_s", lowPrioBuildCommand("sh", "-c", "yes & sleep 30"), end(cancel))
		cancel()
		if err == nil || time.Since(began) > 10*time.Second {
			t.Errorf("%s: %v after %s", name, err, time.Since(began))
		}
	}
}
