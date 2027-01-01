package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func withAgentUID(t *testing.T, uid int) {
	old := agentUID
	t.Cleanup(func() { agentUID = old })
	agentUID = func() int { return uid }
}

func TestRegistryLoginCapability(t *testing.T) {
	old := ownStoreConf
	t.Cleanup(func() { ownStoreConf = old })
	ownStoreConf = filepath.Join(t.TempDir(), "own-store.conf")
	t.Setenv(buildRootlessEnv, "1")
	withBuildSlice(t, true)
	withAgentUID(t, 0)
	if n := registryLoginCapability(); n != 0 {
		t.Errorf("without a store of its own: %d", n)
	}
	if err := os.WriteFile(ownStoreConf, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if n := registryLoginCapability(); n != registryLoginWireVersion {
		t.Errorf("a host that can: %d", n)
	}
	withAgentUID(t, 1000)
	if n := registryLoginCapability(); n != 0 {
		t.Errorf("not root: %d", n)
	}
}

func TestLoginCoversItsRepository(t *testing.T) {
	l := registryLogin{"registry.test:5000/acme/web", "bob", "pass"}
	for image, want := range map[string]bool{
		"registry.test:5000/acme/web:1":                true,
		"registry.test:5000/acme/web@sha256:abc":       true,
		"registry.test:5000/acme/web":                  false,
		"registry.test:5000/acme/web2:1":               false,
		"registry.test:5000/acme/web/x:1":              false,
		"registry.test:5000/acme/web:1/x":              false,
		"registry.test/acme/web:1":                     false,
		"other.test/registry.test:5000/acme/web:1":     false,
		"registry.test:5000/acme/web@evil.test/acme:1": false,
	} {
		if got := l.covers(image); got != want {
			t.Errorf("%s: %v", image, got)
		}
	}
	for _, l := range []registryLogin{{}, {"registry.test/a", "", "p"}, {"registry.test/a", "u", ""}, {"", "u", "p"}} {
		if l.covers("registry.test/a:1") || l.covers(":1") {
			t.Errorf("%+v covers an image", l)
		}
	}
	var file struct {
		Auths map[string]struct{ Auth string }
	}
	if err := json.Unmarshal(l.authFile(), &file); err != nil || len(file.Auths) != 1 {
		t.Fatalf("%v, %v", file, err)
	}
	if b, _ := base64.StdEncoding.DecodeString(file.Auths[l.Repository].Auth); string(b) != "bob:pass" {
		t.Errorf("auth is %q", b)
	}
}

// What a registry or podman says is never passed on.
func TestPullFailureSaysItsOwnWords(t *testing.T) {
	for out, want := range map[string]string{
		"Error: initializing source docker://r/a:1: unable to retrieve auth token: invalid username/password: unauthorized": pullRefused + "r/a:1",
		"requested access to the resource is denied":                             pullRefused + "r/a:1",
		"reading manifest 1 in r/a: manifest unknown":                            pullMissing + "r/a:1",
		"no image found in image index for architecture amd64":                   pullMissing + "r/a:1 for linux/amd64",
		"writing blob: write /run/x: no space left on device":                    "no space left on device",
		"toomanyrequests: You have reached your pull rate limit":                 "the registry allows no more pulls for now: r/a:1",
		"proxyconnect tcp: dial tcp 127.0.0.1:0: connect: connection refused":    "no valid https",
		"tls: failed to verify certificate: x509: certificate signed by unknown": "no valid https",
		"dial tcp: lookup r: no such host":                                       "could not be reached",
		"something with MARKED in it":                                            "the image could not be pulled: r/a:1",

		// What registries say, as podman writes it.
		"initializing source docker://r/a:1: reading manifest 1 in r/a: denied: requested access to the resource is denied": pullRefused + "r/a:1",
		"reading manifest 1 in r/a: errors:\ndenied: denied\nunauthorized: authentication required":                         pullRefused + "r/a:1",
		"reading manifest 1 in r/a: denied: Permission \"x.get\" denied on resource":                                        pullRefused + "r/a:1",
		"reading manifest 1 in r/a: received unexpected HTTP status: 403 Forbidden":                                         pullRefused + "r/a:1",
		"Requesting bearer token: invalid status code from registry 401 (Unauthorized)":                                     pullRefused + "r/a:1",
		"reading manifest 1 in r/a: StatusCode: 404, \"\"":                                                                  pullMissing + "r/a:1",
		"reading manifest 1 in r/a: unknown: repository r/a not found":                                                      pullMissing + "r/a:1",
		"reading manifest 1 in r/a: name unknown: repository name not known to registry":                                    pullMissing + "r/a:1",
		"reading blob sha256:1: unexpected EOF":                                                                             "could not be reached",

		// One with a login of its own and no token address: podman 4.9.3 leaves the word "unauthorized" out.
		"Error: initializing source docker://r/a:1: reading manifest 1 in r/a: authentication required": pullRefused + "r/a:1",
		"reading manifest 1 in r/a: repository name not known to registry":                              pullMissing + "r/a:1",

		// What this host says, with the same words: tried again, and nothing the owner could mend.
		"open /some/path: permission denied":                            "the image could not be pulled",
		"writing blob: mkdir /pt/overlay: permission denied: unknown":   "the image could not be pulled",
		"exec: \"newuidmap\": executable file not found in $PATH":       "the image could not be pulled",
		"stat /run/user/1/x: not found":                                 "the image could not be pulled",
		"open /etc/containers/certificate.pem: operation not permitted": "the image could not be pulled",
		"Get \"https://r/v2/\": Proxy Authentication Required":          "the image could not be pulled",
		"write /pt/geofence: file too large":                            "the image could not be pulled",
		"systemd: access forbidden by policy":                           "the image could not be pulled",
	} {
		if got := pullFailure("r/a:1", out).Error(); !strings.Contains(got, want) || strings.Contains(got, "MARKED") {
			t.Errorf("%q: %q", out, got)
		}
	}
	// Nor does a word in the image's own name count.
	if got := pullFailure("r.test/no such host/denied:1", "reading manifest 1 in r.test/no such host/denied: exit status 1").Error(); !strings.HasPrefix(got, "the image could not be pulled") {
		t.Error(got)
	}
	for _, why := range []string{pullRefused, pullMissing, pullPrivate} {
		if !isTenantBuildInputFault("template.build_from_image", why+"r/a:1", map[string]any{"buildLogs": why + "r/a:1"}) {
			t.Errorf("%q would page somebody", why)
		}
	}
}

// The login is asked for until a control plane that knows the question answers, for a time.
// Only a 409 ends that before. None of it counts as the build's time.
func TestAskRegistryLogin(t *testing.T) {
	oldURL, oldHost, every, wait := cpURL, hostID, buildAskEvery, buildAskWait
	t.Cleanup(func() { cpURL, hostID, buildAskEvery, buildAskWait = oldURL, oldHost, every, wait })
	buildAskEvery, buildAskWait = 100*time.Millisecond, 2*time.Second
	const older, login = `{"error":"no such build"}`, `{"repository":"r.test/a","username":"u","password":"p"}`
	asks, unknown, status, body := 0, 0, 200, ""
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var asked map[string]any
		_ = json.NewDecoder(r.Body).Decode(&asked)
		if r.Method != "POST" || r.URL.Path != "/internal/hosts/host_t/build-login" || len(asked) != 1 || asked["commandId"] != "cmd_1" {
			t.Errorf("%s %s %v", r.Method, r.URL.Path, asked)
		}
		if asks++; asks <= unknown {
			http.Error(w, older, http.StatusNotFound)
			return
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	defer cp.Close()
	cpURL, hostID = cp.URL, "host_t"
	const gone, notAsked = "the login for r.test/a was removed from the app", "the login of the registry could not be asked for"
	for _, c := range []struct {
		name            string
		unknown, status int
		body            string
		asks            int // -1: until the time for it is over
		says            string
	}{
		{"at once", 0, 200, login, 1, ""},
		{"an older control plane first", 2, 200, login, 3, ""},
		{"it was removed", 0, 409, `{"error":"` + gone + `"}`, 1, gone},
		{"older ones only", 0, 404, older, -1, notAsked},
	} {
		asks, unknown, status, body = 0, c.unknown, c.status, c.body
		buildSlotAt.Store("tpl_ask", time.Now().Add(-time.Hour))
		began := time.Now()
		l, err := askRegistryLogin(context.Background(), "tpl_ask", "cmd_1")
		waited := time.Since(began)
		if c.says == "" && (err != nil || l != (registryLogin{"r.test/a", "u", "p"})) {
			t.Errorf("%s: %v, %v", c.name, l, err)
		}
		if c.says != "" && (err == nil || !strings.HasPrefix(err.Error(), c.says)) {
			t.Errorf("%s: %v", c.name, err)
		}
		if (c.asks >= 0 && asks != c.asks) || (c.asks < 0 && asks < 3) {
			t.Errorf("%s: asked %d times", c.name, asks)
		}
		built := map[string]any{}
		stampBuildActive(built, "tpl_ask")
		// The hour before it asked is the build's, the wait is not.
		if more := built["buildActiveMs"].(int64) - time.Hour.Milliseconds(); more < 0 || (asks > 1 && more > waited.Milliseconds()/2) {
			t.Errorf("%s: of a wait of %s, %d ms are billed", c.name, waited, more)
		}
	}
	// One that is stopped does not ask.
	ctx, stop := context.WithCancel(context.Background())
	stop()
	unknown, asks = 9, 0
	if _, err := askRegistryLogin(ctx, "tpl_ask", "cmd_1"); err == nil || asks != 0 {
		t.Errorf("stopped: %v after %d asks", err, asks)
	}
}

func registryAt(t *testing.T, err error, ips ...string) {
	old := lookupRegistry
	t.Cleanup(func() { lookupRegistry = old })
	lookupRegistry = func(_ context.Context, _, host string) (addrs []netip.Addr, _ error) {
		if host != "r.test" {
			t.Errorf("looked up %q", host)
		}
		for _, ip := range ips {
			addrs = append(addrs, netip.MustParseAddr(ip))
		}
		return addrs, err
	}
}

func TestPrivateRegistry(t *testing.T) {
	t.Setenv("PT_BUILD_EGRESS", "")
	for _, c := range []struct {
		want bool
		err  error
		ips  []string
	}{
		{true, nil, []string{"10.0.8.2"}},
		{true, nil, []string{"::ffff:192.168.1.1", "fd12::1", "127.0.0.1"}},
		{true, nil, []string{"100.64.0.1", "172.31.0.1", "169.254.169.254", "::1"}},
		{false, nil, []string{"10.0.8.2", "203.0.113.9"}},
		{false, nil, []string{"172.32.0.1"}},
		{false, nil, []string{"2001:db8::1"}},
		{false, nil, nil},
		{false, errors.New("no such host"), nil},
	} {
		registryAt(t, c.err, c.ips...)
		for _, image := range []string{"r.test/a:1", "r.test:5000/a/b@sha256:abc"} {
			if got := privateRegistry(image); got != c.want {
				t.Errorf("%s at %v, %v: %v", image, c.ips, c.err, got)
			}
		}
	}
	registryAt(t, nil, "10.0.8.2")
	t.Setenv("PT_BUILD_EGRESS", "audit")
	if privateRegistry("r.test/a:1") {
		t.Error("refused by a host that lets a build through")
	}
	// An address in place of a name.
	t.Setenv("PT_BUILD_EGRESS", "")
	lookupRegistry = net.DefaultResolver.LookupNetIP
	for image, want := range map[string]bool{"10.0.8.2:5000/a:1": true, "[fd12::1]:5000/a:1": true, "[fd12::1]/a:1": true, "203.0.113.9/a:1": false} {
		if got := privateRegistry(image); got != want {
			t.Errorf("%s: %v", image, got)
		}
	}
}

// The build ends before podman when anything about the login is not right.
func TestNoPullWithoutItsLogin(t *testing.T) {
	free := int64(500)
	ran := withStores(t, &free)
	launcherDir(t)
	oldConf, oldAsk := ownStoreConf, askRegistryLogin
	t.Cleanup(func() { ownStoreConf, askRegistryLogin = oldConf, oldAsk })
	ownStoreConf = "/dev/null"
	withAgentUID(t, 0)
	gone := errors.New("The login for r.test/a was removed from the app.")
	for _, c := range []struct {
		name, store string
		uid         int
		login       registryLogin
		err         error
		says        string
	}{
		{"its registry is at a private address", ownStore, 0, registryLogin{}, errors.New("asked for the login"), pullPrivate + "r.test/a:1"},
		{"it was removed", ownStore, 0, registryLogin{}, gone, gone.Error()},
		{"it is for another repository", ownStore, 0, registryLogin{"r.test/b", "u", "p"}, nil, "not for the repository"},
		{"in the store all builds share", "", 0, registryLogin{"r.test/a", "u", "p"}, nil, "cannot pull an image with a login"},
		{"an agent that is not root", ownStore, 1000, registryLogin{"r.test/a", "u", "p"}, nil, "cannot pull an image with a login"},
	} {
		withAgentUID(t, c.uid)
		at := "203.0.113.9"
		if strings.HasPrefix(c.says, pullPrivate) {
			at = "10.0.8.2"
		}
		registryAt(t, nil, at)
		_ = os.Remove(ran)
		askRegistryLogin = func(context.Context, string, string) (registryLogin, error) { return c.login, c.err }
		image := "r.test/a:1"
		if c.store != "" {
			image = ownStoreFence + image
		}
		s, image, err := startBuildStore(c.store, image, nil)
		if err != nil {
			t.Fatal(err)
		}
		logs, err := buildTemplateFromImage(context.Background(), "tpl_login", "t", image, "", "cmd_1", s, 0, 0, "/nowhere")
		if err == nil || !strings.Contains(err.Error(), c.says) || strings.Contains(logs+err.Error(), "\"p\"") {
			t.Errorf("%s: %q, %v", c.name, logs, err)
		}
		if b, _ := os.ReadFile(ran); strings.Contains(string(b), "pull") || strings.Contains(string(b), "template-from-docker.sh") {
			t.Errorf("%s: ran %s", c.name, b)
		}
	}
}

// A cancel ends the wait for the login, and the slot is free for the next build.
func TestCancelEndsTheWaitForALogin(t *testing.T) {
	free := int64(500)
	withStores(t, &free)
	launcherDir(t)
	oldConf, oldURL, oldHost, oldGate := ownStoreConf, cpURL, hostID, buildGate
	t.Cleanup(func() { ownStoreConf, cpURL, hostID, buildGate = oldConf, oldURL, oldHost, oldGate })
	ownStoreConf, hostID, buildGate = "/dev/null", "host_t", make(chan struct{}, 1)
	withAgentUID(t, 0)
	asked, ended := make(chan struct{}, 8), make(chan struct{})
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked <- struct{}{}
		http.Error(w, `{"error":"no such build"}`, http.StatusNotFound)
	}))
	defer cp.Close()
	cpURL = cp.URL
	s, image, err := startBuildStore(ownStore, ownStoreFence+"r.test/a:1", nil)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		defer close(ended)
		_, err = buildTemplateFromImage(context.Background(), "tpl_w", "t", image, "", "cmd_1", s, 0, 0, "/nowhere")
	}()
	<-asked
	time.Sleep(50 * time.Millisecond)
	cancelTemplateBuild("tpl_w")
	select {
	case <-ended:
	case <-time.After(time.Second):
		t.Fatal("the build still waits, and has its slot")
	}
	if !errors.Is(err, context.Canceled) || len(buildGate) != 0 {
		t.Errorf("it ended with %v, and %d slots are taken", err, len(buildGate))
	}
}
