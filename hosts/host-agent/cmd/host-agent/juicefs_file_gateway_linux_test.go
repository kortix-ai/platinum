//go:build linux

package main

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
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
	// A name repeated in one archive lands in archive order: the last wins.
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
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

// Parts written concurrently at their offsets reassemble exactly; the
// staging file is reserved and hidden; a part whose checksum does not match
// is refused; a size mismatch never renames; abort is idempotent.
func TestJuiceFSFileGatewayMultipart(t *testing.T) {
	e := newGatewayEnv(t)
	const id = "vup_01J9Z3K4M5N6P7Q8R9S0T1V2W3"
	const partSize, parts = 64 << 10, 7
	data := make([]byte, partSize*parts-1234)
	for i := range data {
		data[i] = byte(i*31 + i/977)
	}
	mq := func(extra ...string) url.Values {
		q := url.Values{"path": {"big/file.bin"}, "upload": {id}}
		for i := 0; i+1 < len(extra); i += 2 {
			q.Set(extra[i], extra[i+1])
		}
		return q
	}
	size := strconv.Itoa(len(data))
	if code, out := e.do(t, http.MethodPost, "mpu-create", mq("size", size), nil); code != http.StatusCreated {
		t.Fatalf("create: %d %v", code, out)
	}
	putPart := func(n int, body []byte, sum string) (int, map[string]any) {
		req, _ := http.NewRequest(http.MethodPut, e.srv.URL+"/mpu-part?"+mq("offset", strconv.Itoa(n*partSize)).Encode(), bytes.NewReader(body))
		if sum != "" {
			req.Header.Set("X-Pt-Sha256", sum)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out := map[string]any{}
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}
	chunk := func(n int) []byte { return data[n*partSize : min((n+1)*partSize, len(data))] }
	// Wrong checksum: refused, reported as such.
	if code, out := putPart(2, chunk(2), strings.Repeat("0", 64)); code != http.StatusBadRequest || out["code"] != "part_checksum_mismatch" {
		t.Fatalf("mismatched part: %d %v", code, out)
	}
	var wg sync.WaitGroup
	for n := parts - 1; n >= 0; n-- {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			sum := sha256.Sum256(chunk(n))
			if code, out := putPart(n, chunk(n), hex.EncodeToString(sum[:])); code != http.StatusOK || out["sha256"] != hex.EncodeToString(sum[:]) {
				t.Errorf("part %d: %d %v", n, code, out)
			}
		}(n)
	}
	wg.Wait()
	// Staging is invisible to list and unreachable by name.
	if _, out := e.do(t, http.MethodGet, "list", p("big"), nil); len(out["entries"].([]any)) != 0 {
		t.Fatalf("staging file listed: %v", out["entries"])
	}
	if code, out := e.do(t, http.MethodGet, "get", p("big/.pt-mpu-"+id), nil); code != http.StatusBadRequest || out["code"] != "path_reserved" {
		t.Fatalf("staging by name: %d %v", code, out)
	}
	if code, out := e.do(t, http.MethodPost, "mpu-complete", mq("size", strconv.Itoa(len(data)+1)), nil); code != http.StatusConflict || out["code"] != "upload_size_mismatch" {
		t.Fatalf("wrong size complete: %d %v", code, out)
	}
	if _, err := os.Stat(filepath.Join(e.live, "big/file.bin")); !os.IsNotExist(err) {
		t.Fatalf("size mismatch renamed the target: %v", err)
	}
	whole := sha256.Sum256(data)
	for i := 0; i < 2; i++ { // the second is a replay
		if code, out := e.do(t, http.MethodPost, "mpu-complete", mq("size", size, "sha256", hex.EncodeToString(whole[:])), nil); code != http.StatusCreated {
			t.Fatalf("complete %d: %d %v", i, code, out)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(e.live, "big/file.bin")); !bytes.Equal(b, data) {
		t.Fatalf("reassembled file differs (len %d)", len(b))
	}
	for i := 0; i < 2; i++ {
		if code, out := e.do(t, http.MethodDelete, "mpu-abort", mq(), nil); code != http.StatusOK {
			t.Fatalf("abort %d: %d %v", i, code, out)
		}
	}
	if code, out := putPart(0, chunk(0), ""); code != http.StatusNotFound || out["code"] != "upload_staging_missing" {
		t.Fatalf("part after complete: %d %v", code, out)
	}
	e.assertOutsideUntouched(t)
}

// Every wire-3 operation stays below the pinned live directory: traversal and
// reserved names are refused, a planted link is never followed, and nothing
// outside is read or written.
func TestJuiceFSFileGatewayV3Confinement(t *testing.T) {
	e := newGatewayEnv(t)
	const batch = "vbu_01J9Z3K4M5N6P7Q8R9S0T1V2W3"
	if err := os.Symlink(filepath.Join(e.outside, "secret"), filepath.Join(e.live, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(e.outside, filepath.Join(e.live, "dirlink")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(e.live, "d"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(e.live, "d/f"), []byte("inside"), 0o644); err != nil {
		t.Fatal(err)
	}
	jsonBody := func(v any) []byte { b, _ := json.Marshal(v); return b }
	bq := func(kv ...string) url.Values {
		q := url.Values{"upload": {batch}}
		for i := 0; i+1 < len(kv); i += 2 {
			q.Set(kv[i], kv[i+1])
		}
		return q
	}
	tarOf := func(name string, typ byte) []byte {
		var buf bytes.Buffer
		tw := tar.NewWriter(&buf)
		_ = tw.WriteHeader(&tar.Header{Name: name, Typeflag: typ, Size: 1, Mode: 0o644, Linkname: e.outside})
		if typ == tar.TypeReg {
			_, _ = tw.Write([]byte("x"))
		}
		_ = tw.Close()
		return buf.Bytes()
	}
	for _, bad := range []string{"../outside/secret", "a/../../outside/secret", "/etc/passwd", "./x", "a//b", ".pt-upload-x", ".pt-mpu-x", "d/.pt-mpu-" + batch} {
		for _, c := range []struct {
			method, op string
			q          url.Values
			body       []byte
		}{
			{http.MethodGet, "ls", p(bad), nil},
			{http.MethodGet, "read", p(bad), nil},
			{http.MethodDelete, "rm", p(bad), nil},
			{http.MethodPost, "cp", nil, jsonBody(map[string]any{"sources": []string{bad}, "destination": "copied"})},
			{http.MethodPost, "cp", nil, jsonBody(map[string]any{"sources": []string{"d/f"}, "destination": bad})},
			{http.MethodPut, "entries", bq(), tarOf(bad, tar.TypeReg)},
			{http.MethodPut, "part", bq("path", bad, "offset", "0", "size", "1"), []byte("x")},
			{http.MethodPost, "close", bq(), jsonBody(map[string]any{"files": []map[string]any{{"path": bad, "size": 1}}})},
			{http.MethodPost, "abort", bq(), jsonBody(map[string]any{"paths": []string{bad}})},
		} {
			if c.op == "entries" && bad == "./x" {
				continue // a leading "./" is ordinary tar spelling for "x"
			}
			if code, out := e.do(t, c.method, c.op, c.q, c.body); code != http.StatusBadRequest {
				t.Errorf("%s %q: status %d %v, want 400", c.op, bad, code, out)
			}
		}
	}
	// Through a planted link: refused, never followed.
	for _, c := range []struct {
		method, op string
		q          url.Values
		body       []byte
	}{
		{http.MethodGet, "read", p("link"), nil},
		{http.MethodGet, "read", p("dirlink/secret"), nil},
		{http.MethodGet, "ls", p("dirlink/secret"), nil},
		{http.MethodDelete, "rm", p("dirlink/secret"), nil},
		{http.MethodPost, "cp", nil, jsonBody(map[string]any{"sources": []string{"link"}, "destination": "stolen"})},
		{http.MethodPost, "cp", nil, jsonBody(map[string]any{"sources": []string{"dirlink/secret"}, "destination": "stolen"})},
		{http.MethodPost, "cp", nil, jsonBody(map[string]any{"sources": []string{"d/f"}, "destination": "dirlink/planted"})},
		{http.MethodPut, "entries", bq(), tarOf("dirlink/planted", tar.TypeReg)},
		{http.MethodPut, "entries", bq(), tarOf("evil", tar.TypeSymlink)},
		{http.MethodPut, "part", bq("path", "dirlink/planted", "offset", "0", "size", "1"), []byte("x")},
		{http.MethodPost, "close", bq(), jsonBody(map[string]any{"files": []map[string]any{{"path": "dirlink/secret", "size": 11}}})},
	} {
		code, out := e.do(t, c.method, c.op, c.q, c.body)
		if code < 400 {
			t.Errorf("%s %v: status %d %v, want a refusal", c.op, c.q, code, out)
		}
	}
	// A recursive listing reports the links as links and does not descend.
	code, out := e.do(t, http.MethodGet, "ls", url.Values{"path": {""}, "recursive": {"1"}}, nil)
	if code != http.StatusOK {
		t.Fatalf("ls -r: %d %v", code, out)
	}
	for _, raw := range out["entries"].([]any) {
		entry := raw.(map[string]any)
		if strings.HasPrefix(entry["path"].(string), "dirlink/") || strings.HasPrefix(entry["path"].(string), "link/") {
			t.Errorf("listing descended through a link: %v", entry)
		}
		if (entry["path"] == "link" || entry["path"] == "dirlink") && entry["type"] != "symlink" {
			t.Errorf("link reported as %v", entry["type"])
		}
	}
	// A recursive copy of a tree holding links copies no link target.
	if err := os.Symlink(e.outside, filepath.Join(e.live, "d/inner")); err != nil {
		t.Fatal(err)
	}
	if code, out := e.do(t, http.MethodPost, "cp", nil, jsonBody(map[string]any{"sources": []string{"d"}, "destination": "d2", "recursive": true})); code != http.StatusOK {
		t.Fatalf("cp -r: %d %v", code, out)
	}
	if _, err := os.Lstat(filepath.Join(e.live, "d2/inner")); !os.IsNotExist(err) {
		t.Fatalf("recursive copy reproduced a link: %v", err)
	}
	if b, _ := os.ReadFile(filepath.Join(e.live, "d2/f")); string(b) != "inside" {
		t.Fatalf("recursive copy: %q", b)
	}
	// Removing a link removes the link, never its target; the root is refused.
	if code, _ := e.do(t, http.MethodDelete, "rm", url.Values{"path": {"dirlink"}, "recursive": {"1"}}, nil); code != http.StatusOK {
		t.Fatalf("rm dirlink: %d", code)
	}
	if code, _ := e.do(t, http.MethodDelete, "rm", url.Values{"path": {""}, "recursive": {"1"}}, nil); code != http.StatusBadRequest {
		t.Fatalf("rm root: %d", code)
	}
	e.assertOutsideUntouched(t)
	e.assertNoTemp(t)
}

// An upload without force never replaces an existing path, and a large file
// appears only at close, whole, in one rename.
func TestJuiceFSFileGatewayBatchCreateOnlyAndAtomicClose(t *testing.T) {
	e := newGatewayEnv(t)
	const batch = "vbu_01J9Z3K4M5N6P7Q8R9S0T1V2W4"
	if err := os.WriteFile(filepath.Join(e.live, "keep.txt"), []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(e.live, "big.bin"), []byte("old big"), 0o644); err != nil {
		t.Fatal(err)
	}
	q := func(force bool, kv ...string) url.Values {
		v := url.Values{"upload": {batch}}
		if force {
			v.Set("force", "1")
		}
		for i := 0; i+1 < len(kv); i += 2 {
			v.Set(kv[i], kv[i+1])
		}
		return v
	}
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, f := range []struct{ name, body string }{{"new.txt", "fresh"}, {"keep.txt", "clobbered"}} {
		_ = tw.WriteHeader(&tar.Header{Name: f.name, Typeflag: tar.TypeReg, Size: int64(len(f.body)), Mode: 0o644})
		_, _ = tw.Write([]byte(f.body))
	}
	_ = tw.Close()
	code, out := e.do(t, http.MethodPut, "entries", q(false), buf.Bytes())
	if code != http.StatusConflict || out["code"] != "already_exists" || out["path"] != "keep.txt" {
		t.Fatalf("entries onto an existing path: %d %v", code, out)
	}
	if b, _ := os.ReadFile(filepath.Join(e.live, "keep.txt")); string(b) != "original" {
		t.Fatalf("create-only entries replaced a file: %q", b)
	}
	// Two parts of a new big.bin, in reverse order.
	data := bytes.Repeat([]byte("0123456789abcdef"), 4096)
	half := len(data) / 2
	size := strconv.Itoa(len(data))
	for _, part := range []struct {
		off  int
		body []byte
	}{{half, data[half:]}, {0, data[:half]}} {
		if code, out := e.do(t, http.MethodPut, "part", q(false, "path", "big.bin", "offset", strconv.Itoa(part.off), "size", size), part.body); code != http.StatusOK {
			t.Fatalf("part at %d: %d %v", part.off, code, out)
		}
		// Until close the target is exactly what it was.
		if b, _ := os.ReadFile(filepath.Join(e.live, "big.bin")); string(b) != "old big" {
			t.Fatalf("a part changed the target before close: %q", b)
		}
	}
	files := map[string]any{"files": []map[string]any{{"path": "big.bin", "size": len(data)}}}
	body, _ := json.Marshal(files)
	code, out = e.do(t, http.MethodPost, "close", q(false), body)
	if code != http.StatusConflict || out["code"] != "already_exists" || out["path"] != "big.bin" {
		t.Fatalf("close onto an existing path without force: %d %v", code, out)
	}
	if b, _ := os.ReadFile(filepath.Join(e.live, "big.bin")); string(b) != "old big" {
		t.Fatalf("create-only close replaced a file: %q", b)
	}
	// With force the whole new file replaces the old one in one rename; a
	// replayed close is answered as done.
	for i := 0; i < 2; i++ {
		if code, out := e.do(t, http.MethodPost, "close", q(true), body); code != http.StatusOK {
			t.Fatalf("close %d with force: %d %v", i, code, out)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(e.live, "big.bin")); !bytes.Equal(b, data) {
		t.Fatalf("closed file differs (len %d)", len(b))
	}
	entries, _ := os.ReadDir(e.live)
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), juicefsGatewayMultipartPrefix) || strings.HasPrefix(entry.Name(), juicefsGatewayTempPrefix) {
			t.Fatalf("staging left behind: %s", entry.Name())
		}
	}
	e.assertOutsideUntouched(t)
}
