package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The same base image pulled from Docker Hub and by way of a mirror, which works, breaks
// off, stands still or is not there: every build works. PT_BUILD_VM_E2E_MIRROR is the port
// of a Docker Hub mirror (infra/registry-mirror) at 10.42.0.1.
func TestBuildVME2EMirror(t *testing.T) {
	real, err := strconv.Atoi(os.Getenv("PT_BUILD_VM_E2E_MIRROR"))
	if err != nil {
		t.Skip("needs a mirror: PT_BUILD_VM_E2E_MIRROR=<port>")
	}
	dir := t.TempDir()
	oldUnit, oldListen := mirrorUnit, mirrorListen
	t.Cleanup(func() { mirrorUnit, mirrorListen = oldUnit, oldListen })
	mirrorUnit, mirrorListen = filepath.Join(dir, "unit"), filepath.Join(dir, "listen")

	to, _ := url.Parse(fmt.Sprintf("http://10.42.0.1:%d", real))
	// atHalf is a mirror that does this after half of a layer.
	atHalf := func(then func(r *http.Request)) http.Handler {
		p := httputil.NewSingleHostReverseProxy(to)
		p.ModifyResponse = func(res *http.Response) error {
			if strings.Contains(res.Request.URL.Path, "/blobs/") && res.ContentLength > 1<<20 {
				res.Body = &halfBody{res.Body, res.ContentLength / 2, func() { then(res.Request) }}
			}
			return nil
		}
		return p
	}
	listen := func(h http.Handler) int {
		l, err := net.Listen("tcp", "10.42.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		s := &http.Server{Handler: h}
		go func() { _ = s.Serve(l) }()
		t.Cleanup(func() { _ = s.Close() })
		return l.Addr().(*net.TCPAddr).Port
	}
	other := listen(http.NotFoundHandler())
	for _, c := range []struct {
		name   string
		port   int
		failed bool
	}{
		{"from Docker Hub", 0, false},
		{"by the mirror", real, false},
		{"by the mirror again", real, false},
		{"by one that breaks off", listen(atHalf(func(*http.Request) {})), true},
		{"by one that stands still", listen(atHalf(func(r *http.Request) { <-r.Context().Done() })), true},
		{"by one that is not there", 1, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Setenv("PT_BUILD_VM", "1")
			t.Setenv("PT_GUEST_HOST_TCP_PORTS", fmt.Sprintf("%d,%d", other, c.port))
			_ = os.Remove(mirrorUnit)
			if c.port > 0 {
				if err := os.WriteFile(mirrorUnit, nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(mirrorListen, []byte(fmt.Sprintf("REGISTRY_HTTP_ADDR=10.42.0.1:%d\n", c.port)), 0o600); err != nil {
				t.Fatal(err)
			}
			build, said := buildVMBuilds(t)
			_, logs, err := build(context.Background(), buildVMRequest{}, map[string]string{"Dockerfile": fmt.Sprintf(`FROM node:22
RUN node --version && ! timeout 3 bash -c 'echo > /dev/tcp/10.42.0.1/%d' && echo the rest is closed
`, other)})
			if err != nil || !strings.Contains(logs, "the rest is closed\n") {
				t.Fatalf("%v\n%s", err, logs)
			}
			if failed := strings.Contains(said(), "The image mirror failed, "); failed != c.failed {
				t.Errorf("the log says the mirror failed: %v\n%s", failed, said())
			}
			// What Docker Hub says of an image it does not have reaches the customer.
			if c.port == real {
				_, _, err := build(context.Background(), buildVMRequest{}, map[string]string{"Dockerfile": "FROM node:no-such-tag\n"})
				if err == nil || !strings.Contains(err.Error(), "manifest unknown") {
					t.Errorf("an image that is not there: %v", err)
				}
			}
		})
	}
}

// halfBody is an answer of which only so much comes, and then does that.
type halfBody struct {
	io.ReadCloser
	left int64
	then func()
}

func (b *halfBody) Read(p []byte) (int, error) {
	if b.left <= 0 {
		b.then()
		return 0, io.ErrUnexpectedEOF
	}
	n, err := b.ReadCloser.Read(p[:min(len(p), int(b.left))])
	b.left -= int64(n)
	return n, err
}
