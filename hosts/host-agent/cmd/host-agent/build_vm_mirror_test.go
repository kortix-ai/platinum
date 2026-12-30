package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Whatever the mirror does, podman gets the whole layer, and the mirror is asked again
// only when it had one.
func TestTheRelayFinishesFromDockerHub(t *testing.T) {
	layer := bytes.Repeat([]byte("0123456789abcdef"), 1<<18) // 4 MiB
	serve := func(w http.ResponseWriter, r *http.Request) {
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(layer))
	}
	whole := fmt.Sprint(len(layer))
	for name, c := range map[string]struct {
		mirror http.HandlerFunc
		hub    int32 // how often Docker Hub is asked for two layers
		again  bool  // the mirror is asked for the second
	}{
		"has it":         {serve, 0, true},
		"has it not":     {http.NotFound, 2, true},
		"is broken":      {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }, 2, false},
		"is at its rate": {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(429) }, 2, false},
		"is not there":   {nil, 2, false},
		"breaks off": {func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", whole)
			_, _ = w.Write(layer[:3<<20])
			panic(http.ErrAbortHandler)
		}, 2, false},
		"sends nothing": {func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", whole)
			w.WriteHeader(200)
		}, 2, false},
		"stands still": {func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", whole)
			_, _ = w.Write(layer[:3<<20])
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}, 2, false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var hubAsked, mirrorAsked atomic.Int32
			hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.URL.Path == "/token":
					if r.URL.Query().Get("scope") != "repository:library/debian:pull" {
						t.Errorf("asked for a token with %s", r.URL)
					}
					_, _ = io.WriteString(w, `{"token":"anon"}`)
				case r.Header.Get("Authorization") != "Bearer anon":
					w.WriteHeader(401)
				default:
					hubAsked.Add(1)
					serve(w, r)
				}
			}))
			defer hub.Close()
			mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mirrorAsked.Add(1)
				if r.Header.Get("Authorization") != "" {
					t.Error("the mirror got a token")
				}
				c.mirror(w, r)
			}))
			defer mirror.Close()
			if c.mirror == nil {
				mirror.Close()
			}
			var said atomic.Int32
			h := newHubRelay(mirror.URL, func(string) { said.Add(1) })
			h.hub.url, h.tokens, h.mirror.every = hub.URL, hub.URL+"/token?service=x", 300*time.Millisecond
			relay := httptest.NewServer(h)
			defer relay.Close()
			for range 2 {
				res, err := http.Get(relay.URL + "/v2/library/debian/blobs/sha256:abc")
				if err != nil {
					t.Fatal(err)
				}
				got, err := io.ReadAll(res.Body)
				res.Body.Close()
				if err != nil || res.StatusCode != 200 || !bytes.Equal(got, layer) {
					t.Fatalf("%s: %d bytes, %v", res.Status, len(got), err)
				}
			}
			if hubAsked.Load() != c.hub {
				t.Errorf("Docker Hub was asked %d times", hubAsked.Load())
			}
			if want := map[bool]int32{true: 0, false: 1}[c.again]; said.Load() != want {
				t.Errorf("the log says %d times that the mirror failed", said.Load())
			}
			if n := mirrorAsked.Load(); c.again && n != 2 || !c.again && n > 1 {
				t.Errorf("the mirror was asked %d times", n)
			}
		})
	}
}

// What the mirror has no tag for is podman's to ask Docker Hub for: a 503 sends it there.
func TestTheRelayLeavesTagsToPodman(t *testing.T) {
	asked := 0
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked++
		if a := r.Header["Accept"]; len(a) != 2 {
			t.Errorf("Accept = %q", a)
		}
		if strings.HasSuffix(r.URL.Path, "/has") {
			w.Header().Set("Content-Type", "application/vnd.oci.image.index.v1+json")
			w.Header().Set("Docker-Content-Digest", "sha256:abc")
			_, _ = io.WriteString(w, "{}")
			return
		}
		w.WriteHeader(404)
	}))
	defer mirror.Close()
	h := newHubRelay(mirror.URL, func(s string) { t.Error(s) })
	h.hub.url, h.tokens = "http://127.0.0.1:1", "http://127.0.0.1:1/token?"
	ask := func(method, path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		r.Header["Accept"] = []string{"a", "b"}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	for _, m := range []string{"GET", "HEAD"} {
		if w := ask(m, "/v2/library/debian/manifests/has"); w.Code != 200 || w.Header().Get("Docker-Content-Digest") != "sha256:abc" ||
			!strings.Contains(w.Header().Get("Content-Type"), "oci.image.index") {
			t.Errorf("%s: %d %v", m, w.Code, w.Header())
		}
		if w := ask(m, "/v2/library/debian/manifests/hasnot"); w.Code != 503 {
			t.Errorf("%s: %d", m, w.Code)
		}
	}
	if w := ask("GET", "/v2/"); w.Code != 200 {
		t.Error(w.Code)
	}
	before := asked
	for path, want := range map[string]int{"/v2/_catalog": 404, "/debug": 404, "/v2/a/tags/list": 404} {
		if w := ask("GET", path); w.Code != want {
			t.Errorf("%s: %d", path, w.Code)
		}
	}
	if w := ask("PUT", "/v2/library/debian/manifests/has"); w.Code != 405 || asked != before {
		t.Errorf("a push: %d, the mirror asked %d times", w.Code, asked-before)
	}
}

// A build that brings a login never goes by way of the mirror.
func TestOnlyABuildWithoutALoginUsesTheMirror(t *testing.T) {
	hostForBuildVMs(t)
	buildVMChecked.ok.Store(true)
	dir := t.TempDir()
	oldUnit, oldListen := mirrorUnit, mirrorListen
	t.Cleanup(func() { mirrorUnit, mirrorListen = oldUnit, oldListen })
	mirrorUnit, mirrorListen = filepath.Join(dir, "unit"), filepath.Join(dir, "listen")
	t.Setenv("PT_GUEST_HOST_TCP_PORTS", "7470,5000")
	is := func(what, want string) {
		t.Helper()
		if got := buildVMMirror(); got != want {
			t.Errorf("%s: %q", what, got)
		}
	}
	is("without a mirror", "")
	if err := os.WriteFile(mirrorUnit, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	is("with one", "http://10.42.0.1:5000")
	if err := os.WriteFile(mirrorListen, []byte("REGISTRY_HTTP_ADDR=10.42.0.1:5001\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	is("at a port guests do not get", "")
	t.Setenv("PT_GUEST_HOST_TCP_PORTS", "5001")
	is("at a port of its own", "http://10.42.0.1:5001")
	t.Setenv("PT_BUILD_VM", "")
	is("on a usual host", "")
	t.Setenv("PT_BUILD_VM", "1")

	for loginOf, want := range map[string]string{"": "http://10.42.0.1:5001", "cmd_1": ""} {
		if got := mirrorOf(buildVMRequest{LoginOf: loginOf}); got != want {
			t.Errorf("with the login of %q: %q", loginOf, got)
		}
	}
}
