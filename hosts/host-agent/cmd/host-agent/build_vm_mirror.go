package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// A build VM keeps no image, so each build pulls its base image anew. A host with a
// Docker Hub mirror (infra/scripts/install-registry-mirror.sh) has most of them.
//
// podman goes back to Docker Hub when a mirror does not answer its first question, but
// a mirror that breaks off later fails the build. So podman does not ask the mirror
// itself: it asks hubRelay, in its own VM, which finishes from Docker Hub what the
// mirror does not.

// Vars for the tests.
var (
	mirrorUnit   = "/etc/systemd/system/platinum-registry-mirror.service"
	mirrorListen = "/etc/platinum/registry-mirror.listen.env"
)

// buildVMMirrorPort is the port of this host's mirror when its build VMs may use it,
// else 0: it is installed, and offered to guests.
func buildVMMirrorPort(guestPorts []string) int {
	if !buildInVM() {
		return 0
	}
	if _, err := os.Stat(mirrorUnit); err != nil {
		return 0
	}
	port := "5000"
	b, _ := os.ReadFile(mirrorListen)
	for _, line := range strings.Split(string(b), "\n") {
		if addr, ok := strings.CutPrefix(line, "REGISTRY_HTTP_ADDR="); ok {
			port = addr[strings.LastIndexByte(addr, ':')+1:]
		}
	}
	n, err := strconv.Atoi(port)
	if err != nil || !slices.Contains(guestPorts, port) {
		return 0
	}
	return n
}

// buildVMMirror is the address a build VM asks for its images, or "".
func buildVMMirror() string {
	if g, _ := guestInputConfig(); g.BuildVMMirrorPort > 0 {
		return fmt.Sprintf("http://%s:%d", l2iso.GatewayIP4, g.BuildVMMirrorPort)
	}
	return ""
}

// mirrorOf is the mirror this build uses. One with a login goes to Docker Hub itself.
func mirrorOf(req buildVMRequest) string {
	if req.LoginOf != "" {
		return ""
	}
	return buildVMMirror()
}

// hubRelay is what podman asks in place of Docker Hub, on the VM's loopback. It has
// what the mirror has from there, and the rest from Docker Hub, as podman would have.
type hubRelay struct {
	mirror, hub registry
	tokens      string
	client      *http.Client
	say         func(string) // to the build's log
	// The mirror failed once, and is not asked again in this build.
	down atomic.Bool
}

// registry has to send so many bytes in so long, or it is as good as gone.
type registry struct {
	url   string
	least int64
	every time.Duration
}

func newHubRelay(mirror string, say func(string)) *hubRelay {
	return &hubRelay{
		mirror: registry{mirror, 1 << 20, 10 * time.Second},
		hub:    registry{"https://registry-1.docker.io", 1, time.Minute},
		tokens: "https://auth.docker.io/token?service=registry.docker.io",
		say:    say,
		client: &http.Client{Transport: &http.Transport{
			DialContext:           (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: 10 * time.Second,
			DisableCompression:    true, // a digest is of the bytes as they come
		}},
	}
}

const relayConf = "/etc/containers/registries.conf.d/10-platinum-mirror.conf"

// useMirror has podman ask a relay to mirror for the images of Docker Hub.
func useMirror(mirror string, say func(string)) error {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	go func() { _ = http.Serve(l, newHubRelay(mirror, say)) }()
	return os.WriteFile(relayConf, []byte(fmt.Sprintf(`[[registry]]
location = "docker.io"
[[registry.mirror]]
location = %q
insecure = true
`, l.Addr())), 0o644)
}

var relayPath = regexp.MustCompile(`^/v2/([a-z0-9._/-]+)/(manifests|blobs)/([A-Za-z0-9._:-]+)$`)

func (h *hubRelay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "only pulls", http.StatusMethodNotAllowed)
		return
	}
	if r.URL.Path == "/v2/" {
		return
	}
	at := relayPath.FindStringSubmatch(r.URL.Path)
	if at == nil {
		http.NotFound(w, r)
		return
	}
	sent := &relayed{w: w, head: r.Method == http.MethodHead}
	if !h.down.Load() {
		answered, err := h.copy(r, h.mirror, "", sent)
		if err == nil && answered {
			return
		}
		if err != nil && r.Context().Err() == nil && h.down.CompareAndSwap(false, true) {
			h.say(fmt.Sprintf("The image mirror failed, so the rest comes from Docker Hub: %v\n", err))
		}
	}
	// A tag is podman's own to ask Docker Hub for, which it does when its mirror has no
	// manifest: then it also gets the real answer for an image that is not there.
	if !strings.HasPrefix(at[3], "sha256:") {
		http.Error(w, "not from the mirror", http.StatusServiceUnavailable)
		return
	}
	var err error
	for left := 3; left > 0; left-- {
		var token string
		var answered bool
		had := sent.n
		if token, err = h.token(r.Context(), at[1]); err == nil {
			if answered, err = h.copy(r, h.hub, token, sent); err == nil {
				if !answered {
					err = errors.New("Docker Hub does not have it")
					break
				}
				return
			}
		}
		if r.Context().Err() != nil {
			return
		}
		if sent.n > had {
			left = 3
		}
		time.Sleep(time.Second)
	}
	if !sent.begun {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	panic(http.ErrAbortHandler) // podman must see that it is cut short
}

// relayed is what podman got of one answer.
type relayed struct {
	w     http.ResponseWriter
	head  bool
	begun bool
	n     int64
}

// copy sends podman the rest of what it asked for, from this registry. False without an
// error is a registry that does not have it.
func (h *hubRelay) copy(r *http.Request, from registry, token string, to *relayed) (bool, error) {
	ctx, cancel := context.WithCancelCause(r.Context())
	defer cancel(nil)
	req, err := http.NewRequestWithContext(ctx, r.Method, from.url+r.URL.Path, nil)
	if err != nil {
		return false, err
	}
	req.Header["Accept"] = r.Header["Accept"]
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	want := http.StatusOK
	if to.n > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", to.n))
		want = http.StatusPartialContent
	}
	res, err := h.client.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode == want:
	case res.StatusCode >= 500, res.StatusCode == http.StatusTooManyRequests, to.begun:
		return false, fmt.Errorf("%s from %s", res.Status, req.URL.Host)
	default:
		return false, nil
	}
	if !to.begun {
		for _, k := range []string{"Content-Type", "Content-Length", "Docker-Content-Digest"} {
			if v := res.Header.Get(k); v != "" {
				to.w.Header().Set(k, v)
			}
		}
		to.begun = true
	}
	if to.head {
		return true, nil
	}
	var got atomic.Int64
	var writing atomic.Bool // podman takes its time, not the registry
	go func() {
		t := time.NewTicker(from.every)
		defer t.Stop()
		for last := int64(0); ; {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				now := got.Load()
				if now-last < from.least && !writing.Load() {
					cancel(fmt.Errorf("%s sent %d bytes in %s", req.URL.Host, now-last, from.every))
					return
				}
				last = now
			}
		}
	}()
	buf := make([]byte, 256<<10)
	for {
		n, err := res.Body.Read(buf)
		if n > 0 {
			writing.Store(true)
			_, werr := to.w.Write(buf[:n])
			writing.Store(false)
			if werr != nil {
				return false, werr
			}
			to.n += int64(n)
			got.Add(int64(n))
		}
		if err == io.EOF {
			return true, nil // net/http says so only at the end that Content-Length names
		}
		if err != nil {
			return false, errors.Join(context.Cause(ctx), err)
		}
	}
}

// token is an anonymous one for pulls of this repository.
func (h *hubRelay) token(ctx context.Context, repo string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, h.tokens+"&scope="+url.QueryEscape("repository:"+repo+":pull"), nil)
	if err != nil {
		return "", err
	}
	res, err := h.client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	var got struct{ Token string }
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&got); err != nil || got.Token == "" {
		return "", fmt.Errorf("Docker Hub gave no token: %s", res.Status)
	}
	return got.Token, nil
}
