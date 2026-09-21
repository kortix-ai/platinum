//go:build linux

package main

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"golang.org/x/sys/unix"
)

// gatewayEnv serves juicefsGatewayServeAt against a temp "live" directory,
// with a sibling "outside" directory that no request may ever touch.
type gatewayEnv struct {
	live, outside string
	srv           *httptest.Server
}

func newGatewayEnv(t *testing.T) *gatewayEnv {
	t.Helper()
	root := t.TempDir()
	env := &gatewayEnv{live: filepath.Join(root, "live"), outside: filepath.Join(root, "outside")}
	for _, d := range []string{env.live, env.outside} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(env.outside, "secret"), []byte("host secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	env.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fd, err := unix.Open(env.live, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		defer unix.Close(fd)
		juicefsGatewayServeAt(w, r, fd, strings.TrimPrefix(r.URL.Path, "/"))
	}))
	t.Cleanup(env.srv.Close)
	return env
}

func (e *gatewayEnv) do(t *testing.T, method, op string, q url.Values, body []byte) (int, map[string]any) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req, _ := http.NewRequest(method, e.srv.URL+"/"+op+"?"+q.Encode(), rdr)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	out := map[string]any{}
	_ = json.Unmarshal(raw, &out)
	if out["_raw"] == nil {
		out["_raw"] = string(raw)
	}
	return resp.StatusCode, out
}

func p(path string) url.Values { return url.Values{"path": {path}} }

func (e *gatewayEnv) assertOutsideUntouched(t *testing.T) {
	t.Helper()
	names, _ := os.ReadDir(e.outside)
	if len(names) != 1 || names[0].Name() != "secret" {
		t.Fatalf("outside directory was modified: %v", names)
	}
	if b, _ := os.ReadFile(filepath.Join(e.outside, "secret")); string(b) != "host secret" {
		t.Fatalf("outside secret was modified: %q", b)
	}
}

func (e *gatewayEnv) assertNoTemp(t *testing.T) {
	t.Helper()
	_ = filepath.Walk(e.live, func(path string, info os.FileInfo, err error) error {
		if err == nil && strings.HasPrefix(info.Name(), juicefsGatewayTempPrefix) {
			t.Fatalf("temp upload left behind: %s", path)
		}
		return nil
	})
}

func TestJuiceFSFileGatewayConfinement(t *testing.T) {
	e := newGatewayEnv(t)
	// A sandbox-planted symlink at the final component and as a directory.
	if err := os.Symlink(filepath.Join(e.outside, "secret"), filepath.Join(e.live, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(e.outside, filepath.Join(e.live, "dirlink")); err != nil {
		t.Fatal(err)
	}

	for _, bad := range []string{"../outside/secret", "a/../../outside/secret", "/etc/passwd", "./x", "a//b", "a/", ".pt-upload-x"} {
		if code, _ := e.do(t, http.MethodGet, "get", p(bad), nil); code != http.StatusBadRequest {
			t.Errorf("get %q: status %d, want 400", bad, code)
		}
		if code, _ := e.do(t, http.MethodPut, "put", p(bad), []byte("x")); code != http.StatusBadRequest {
			t.Errorf("put %q: status %d, want 400", bad, code)
		}
	}
	for _, op := range []struct{ method, op, path string }{
		{http.MethodGet, "get", "link"},
		{http.MethodGet, "get", "dirlink/secret"},
		{http.MethodPut, "put", "link"},
		{http.MethodPut, "put", "dirlink/new"},
		{http.MethodGet, "list", "dirlink"},
		{http.MethodPost, "mkdir", "dirlink/sub"},
		{http.MethodDelete, "delete", "dirlink/secret"},
		{http.MethodGet, "archive-get", "dirlink"},
	} {
		code, body := e.do(t, op.method, op.op, p(op.path), []byte("x"))
		if code != http.StatusBadRequest || body["code"] != "path_unsafe" {
			t.Errorf("%s %s: status %d code %v, want 400 path_unsafe", op.op, op.path, code, body["code"])
		}
	}
	// Deleting the symlink itself removes the link, never its target.
	if code, _ := e.do(t, http.MethodDelete, "delete", p("link"), nil); code != http.StatusOK {
		t.Fatalf("delete link: %d", code)
	}
	// copy/move with an escaping source or destination.
	for _, q := range []url.Values{
		{"source": {"dirlink/secret"}, "destination": {"stolen"}},
		{"source": {"../outside/secret"}, "destination": {"stolen"}},
	} {
		if code, _ := e.do(t, http.MethodPost, "copy", q, nil); code != http.StatusBadRequest {
			t.Errorf("copy %v: status %d, want 400", q, code)
		}
	}
	// Put onto a directory, move into its own subtree, root deletion.
	if code, _ := e.do(t, http.MethodPost, "mkdir", p("d/sub"), nil); code != http.StatusCreated {
		t.Fatalf("mkdir: %d", code)
	}
	if code, body := e.do(t, http.MethodPut, "put", p("d"), []byte("x")); code != http.StatusConflict || body["code"] != "is_directory" {
		t.Errorf("put onto dir: %d %v", code, body["code"])
	}
	if code, body := e.do(t, http.MethodPost, "move", url.Values{"source": {"d"}, "destination": {"d/sub/d"}}, nil); code != http.StatusBadRequest || body["code"] != "invalid_move" {
		t.Errorf("move into own subtree: %d %v", code, body["code"])
	}
	if code, _ := e.do(t, http.MethodDelete, "delete", p(""), nil); code != http.StatusBadRequest {
		t.Errorf("delete root: %d", code)
	}
	// Archives may not smuggle a link or a traversal.
	for _, hdr := range []*tar.Header{
		{Name: "ok/../../outside/x", Typeflag: tar.TypeReg, Size: 1, Mode: 0o644},
		{Name: "evil", Typeflag: tar.TypeSymlink, Linkname: e.outside, Mode: 0o777},
		{Name: "hard", Typeflag: tar.TypeLink, Linkname: "../outside/secret", Mode: 0o644},
	} {
		var buf bytes.Buffer
		tw := tar.NewWriter(&buf)
		_ = tw.WriteHeader(hdr)
		if hdr.Size > 0 {
			_, _ = tw.Write([]byte("x"))
		}
		_ = tw.Close()
		if code, _ := e.do(t, http.MethodPut, "archive-put", p(""), buf.Bytes()); code != http.StatusBadRequest {
			t.Errorf("archive entry %q type %c: status %d, want 400", hdr.Name, hdr.Typeflag, code)
		}
	}
	e.assertOutsideUntouched(t)
	e.assertNoTemp(t)
}

// A guest swaps a directory for a symlink to the host while uploads target
// it. Resolution is per-descriptor, so no upload may ever land outside.
func TestJuiceFSFileGatewaySymlinkSwapRace(t *testing.T) {
	e := newGatewayEnv(t)
	swap := filepath.Join(e.live, "sw")
	var stop atomic.Bool
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for !stop.Load() {
			_ = os.RemoveAll(swap)
			_ = os.Mkdir(swap, 0o755)
			_ = os.RemoveAll(swap)
			_ = os.Symlink(e.outside, swap)
		}
	}()
	for i := 0; i < 300; i++ {
		e.do(t, http.MethodPut, "put", p("sw/f"+strconv.Itoa(i)), []byte("payload"))
	}
	stop.Store(true)
	wg.Wait()
	e.assertOutsideUntouched(t)
}

func TestJuiceFSFileGatewayUploadAtomicity(t *testing.T) {
	e := newGatewayEnv(t)
	if code, _ := e.do(t, http.MethodPut, "put", p("dir/f.txt"), []byte("old contents")); code != http.StatusCreated {
		t.Fatalf("initial put: %d", code)
	}
	// Declared longer than sent: refused, old contents intact, no temp left.
	req, _ := http.NewRequest(http.MethodPut, e.srv.URL+"/put?path=dir/f.txt", strings.NewReader("new"))
	req.Header.Set("X-Pt-Content-Length", "100")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("short body: status %d, want 400", resp.StatusCode)
	}
	// Longer than declared: refused too.
	req, _ = http.NewRequest(http.MethodPut, e.srv.URL+"/put?path=dir/f.txt", strings.NewReader("new contents that run long"))
	req.Header.Set("X-Pt-Content-Length", "3")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("long body: status %d, want 400", resp.StatusCode)
	}
	if b, _ := os.ReadFile(filepath.Join(e.live, "dir/f.txt")); string(b) != "old contents" {
		t.Fatalf("failed upload changed the target: %q", b)
	}
	e.assertNoTemp(t)
	if code, _ := e.do(t, http.MethodPut, "put", p("dir/f.txt"), []byte("new contents")); code != http.StatusCreated {
		t.Fatalf("replace: %d", code)
	}
	if b, _ := os.ReadFile(filepath.Join(e.live, "dir/f.txt")); string(b) != "new contents" {
		t.Fatalf("replace: %q", b)
	}
	// Archive round trip preserves every file and directory.
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	_ = tw.WriteHeader(&tar.Header{Name: "tree/", Typeflag: tar.TypeDir, Mode: 0o755})
	for i := 0; i < 50; i++ {
		body := []byte("file " + strconv.Itoa(i))
		_ = tw.WriteHeader(&tar.Header{Name: "tree/sub/" + strconv.Itoa(i) + ".txt", Typeflag: tar.TypeReg, Size: int64(len(body)), Mode: 0o644})
		_, _ = tw.Write(body)
	}
	_ = tw.Close()
	code, out := e.do(t, http.MethodPut, "archive-put", p("up"), buf.Bytes())
	if code != http.StatusCreated || out["files"] != float64(50) {
		t.Fatalf("archive put: %d %v", code, out)
	}
	req, _ = http.NewRequest(http.MethodGet, e.srv.URL+"/archive-get?path=up", nil)
	resp, err = http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("archive get: %v %v", err, resp)
	}
	tr := tar.NewReader(resp.Body)
	files := 0
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if hdr.Typeflag == tar.TypeReg {
			files++
		}
	}
	resp.Body.Close()
	if files != 50 {
		t.Fatalf("archive get returned %d files", files)
	}
	// A name repeated in one archive lands in archive order: the last wins.
	buf.Reset()
	tw = tar.NewWriter(&buf)
	for _, body := range []string{"first", "second", "third"} {
		_ = tw.WriteHeader(&tar.Header{Name: "dup.txt", Typeflag: tar.TypeReg, Size: int64(len(body)), Mode: 0o644})
		_, _ = tw.Write([]byte(body))
	}
	_ = tw.Close()
	if code, out := e.do(t, http.MethodPut, "archive-put", p("dups"), buf.Bytes()); code != http.StatusCreated {
		t.Fatalf("duplicate archive: %d %v", code, out)
	}
	if b, _ := os.ReadFile(filepath.Join(e.live, "dups/dup.txt")); string(b) != "third" {
		t.Fatalf("duplicate archive entry order: %q", b)
	}
	e.assertNoTemp(t)
}
