//go:build linux

package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// A registry with TLS, real podman, and a password that is searched for on the whole
// machine. Needs what TestOwnStoreE2E does, and nothing else on the host:
//
//	PT_STORE_E2E=1 PT_BUILD_ROOTLESS=1 go test ./cmd/host-agent -run TestRegistryLoginE2E -v
func TestRegistryLoginE2E(t *testing.T) {
	if os.Getenv("PT_STORE_E2E") != "1" {
		t.Skip("needs a build host: PT_STORE_E2E=1 (see the comment)")
	}
	useBuildSliceV.Store(true)
	oldHome, oldMounts, oldConf, oldBytes, oldURL, oldHost := rootlessHome, buildStoreMounts, ownStoreConf, ownStoreBytes, cpURL, hostID
	rootlessHome, buildStoreMounts, ownStoreConf, ownStoreBytes = "/var/lib/pt-builder", "/run/pt-store", "/etc/pt-builder/own-store.conf", 5<<30
	t.Cleanup(func() {
		rootlessHome, buildStoreMounts, ownStoreConf, ownStoreBytes, cpURL, hostID = oldHome, oldMounts, oldConf, oldBytes, oldURL, oldHost
	})
	hostID = "host_login"
	run := func(id, image string) {
		payload, _ := json.Marshal(map[string]any{"templateId": id, "templateName": id, "image": ownStoreFence + image, "store": ownStore, "login": true,
			"rootfsPath": filepath.Join(dataRoot, "templates", id, "rootfs.ext4")})
		handle(context.Background(), hostCommand{ID: "cmd_" + id, Op: "template.build_from_image", Payload: payload})
	}
	if image := os.Getenv("PT_LOGIN_E2E_CHILD"); image != "" { // the agent that dies
		cpURL = os.Getenv("PT_LOGIN_E2E_CP")
		run("lg-restart", image)
		return
	}
	if registryLoginCapability() != registryLoginWireVersion {
		t.Fatal("this host cannot pull with a login")
	}
	launcher, err := rootlessLauncher()
	if err != nil {
		t.Fatal(err)
	}
	sh := func(script string, args ...string) string {
		t.Helper()
		out, err := exec.Command("sh", append([]string{"-c", script, "sh"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v: %s", script, err, out)
		}
		return strings.TrimSpace(string(out))
	}

	// podman uses no proxy for 127.0.0.1, so the registry is at an address of its own.
	const registry, third = "198.18.7.1", "198.18.7.2"
	for _, ip := range []string{registry, third} {
		sh(`ip addr replace "$1/32" dev lo`, ip)
		t.Cleanup(func() { _ = exec.Command("ip", "addr", "del", ip+"/32", "dev", "lo").Run() })
	}

	// The marks: nothing on the machine has them before this test makes them.
	word := make([]byte, 12)
	if _, err := rand.Read(word); err != nil {
		t.Fatal(err)
	}
	user, password := "robot", "mark"+hex.EncodeToString(word)
	basic := base64.StdEncoding.EncodeToString([]byte(user + ":" + password))
	marks := []string{password, basic}
	marked := func(b []byte) bool {
		return bytes.Contains(b, []byte(marks[0])) || bytes.Contains(b, []byte(marks[1]))
	}

	// The image, as files the registry serves.
	saved := "/var/lib/pt-builder/tmp/login-e2e"
	_ = os.RemoveAll(saved)
	t.Cleanup(func() { _ = os.RemoveAll(saved) })
	if out, err := railpackPodman(launcher, "pull", "-q", "docker.io/library/alpine:3.20"); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if out, err := railpackPodman(launcher, "save", "--format", "docker-dir", "-o", saved, "docker.io/library/alpine:3.20"); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	manifest, err := os.ReadFile(filepath.Join(saved, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var parts struct{ MediaType string }
	if err := json.Unmarshal(manifest, &parts); err != nil {
		t.Fatal(err)
	}

	// Who got the login: each request with an Authorization header.
	var mu sync.Mutex
	var got []string
	mirrored := 0
	mode, stalled, goOn := "", make(chan struct{}, 9), make(chan struct{})
	set := func(m string) {
		mu.Lock()
		defer mu.Unlock()
		mode, got, stalled, goOn = m, nil, make(chan struct{}, 9), make(chan struct{})
	}
	received := func() []string { mu.Lock(); defer mu.Unlock(); return append([]string(nil), got...) }
	server := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		m, stalled, goOn := mode, stalled, goOn
		at := "http://" + r.Host
		if r.TLS != nil {
			at = "https://" + r.Host
		}
		if strings.Contains(r.Header.Get("Authorization"), basic) || marked([]byte(r.URL.String())) {
			got = append(got, at+r.URL.Path)
		}
		if r.Host == third+":5443" {
			mirrored++
		}
		mu.Unlock()
		if r.URL.Path == "/token" {
			switch {
			case m == "to a third host" && r.Host != third+":5443":
				http.Redirect(w, r, "https://"+third+":5443/token", http.StatusTemporaryRedirect)
			case m == "to plain http" && r.TLS != nil:
				http.Redirect(w, r, "http://"+registry+":5080/token", http.StatusTemporaryRedirect)
			case r.Header.Get("Authorization") != "Basic "+basic || m == "wrong":
				w.WriteHeader(http.StatusUnauthorized)
				fmt.Fprintf(w, `{"errors":[{"code":"UNAUTHORIZED","message":"no %s"}]}`, r.Header.Get("Authorization")) // says it back
			default:
				fmt.Fprint(w, `{"token":"t0ken"}`)
			}
			return
		}
		if r.Header.Get("Authorization") != "Bearer t0ken" {
			realm := "https://" + registry + ":5443/token"
			if m == "http realm" {
				realm = "http://" + registry + ":5080/token"
			}
			w.Header().Set("WWW-Authenticate", `Bearer realm="`+realm+`",service="r"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		name := filepath.Base(r.URL.Path)
		switch {
		case strings.HasSuffix(r.URL.Path, "/v2/"):
		case strings.Contains(r.URL.Path, "/manifests/") && name == "gone":
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"errors":[{"code":"MANIFEST_UNKNOWN","message":"manifest unknown"}]}`)
		case strings.Contains(r.URL.Path, "/manifests/"):
			w.Header().Set("Content-Type", parts.MediaType)
			w.Header().Set("Docker-Content-Digest", fmt.Sprintf("sha256:%x", sha256.Sum256(manifest)))
			_, _ = w.Write(manifest)
		default:
			b, err := os.ReadFile(filepath.Join(saved, strings.TrimPrefix(name, "sha256:")))
			if err != nil {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Length", fmt.Sprint(len(b)))
			if m == "stall" && len(b) > 1<<20 {
				_, _ = w.Write(b[:len(b)/2])
				w.(http.Flusher).Flush()
				stalled <- struct{}{}
				select {
				case <-goOn:
				case <-r.Context().Done():
					return
				}
				b = b[len(b)/2:]
			}
			_, _ = w.Write(b)
		}
	})
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "login-e2e"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IPAddresses: []net.IP{net.ParseIP(registry), net.ParseIP(third)}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	for _, ip := range []string{registry, third} {
		dir := "/etc/containers/certs.d/" + ip + ":5443"
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		if err := os.WriteFile(dir+"/ca.crt", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644); err != nil {
			t.Fatal(err)
		}
		l, err := net.Listen("tcp", ip+":5443")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = l.Close() })
		go func() {
			s := &http.Server{Handler: server, ErrorLog: log.New(io.Discard, "", 0), TLSConfig: &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}}
			_ = s.ServeTLS(l, "", "")
		}()
	}
	plain, err := net.Listen("tcp", registry+":5080")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = plain.Close() })
	go func() { _ = http.Serve(plain, server) }()

	// The control plane: gives the login, and keeps all it is told.
	const repository = registry + ":5443/acme/web"
	var said bytes.Buffer
	var last map[string]any
	var asked []string
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		if strings.HasSuffix(r.URL.Path, "/build-login") {
			asked = append(asked, strings.TrimSpace(string(b)))
			_ = json.NewEncoder(w).Encode(registryLogin{repository, user, password})
			return
		}
		said.Write(b)
		if strings.HasSuffix(r.URL.Path, "/commands/complete") {
			last = nil
			_ = json.Unmarshal(b, &last)
		}
		fmt.Fprint(w, `{"ok":true}`)
	}))
	defer cp.Close()
	cpURL = cp.URL
	var agentLog bytes.Buffer // written under log's lock, read when nothing builds
	log.SetOutput(&agentLog)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	build := func(id, tag string) string { // the command's error
		run(id, repository+":"+tag)
		mu.Lock()
		defer mu.Unlock()
		why, _ := last["errorMessage"].(string)
		return why
	}

	holders := func() (all []string) {
		links, _ := filepath.Glob("/proc/[0-9]*/fd/*")
		for _, l := range links {
			if to, _ := os.Readlink(l); strings.HasPrefix(to, "/memfd:login") {
				name, _ := os.ReadFile(filepath.Join(filepath.Dir(filepath.Dir(l)), "comm"))
				all = append(all, strings.TrimSpace(string(name)))
			}
		}
		return all
	}
	// Wherever the login could be on this machine, but the memory of the pull.
	nowhere := func(t *testing.T) {
		t.Helper()
		files, _ := filepath.Glob("/proc/[0-9]*/cmdline")
		envs, _ := filepath.Glob("/proc/[0-9]*/environ")
		for _, f := range append(files, envs...) {
			if b, _ := os.ReadFile(f); marked(b) {
				t.Errorf("the login is in %s", f)
			}
		}
		grep := exec.Command("grep", "-rlasF", "-D", "skip", "-f", "-", "/run", "/tmp", "/var/tmp", "/etc", "/root", "/var/log",
			"/var/lib/pt-builder", filepath.Join(dataRoot, "build-stores"), filepath.Join(dataRoot, "templates"))
		grep.Stdin = strings.NewReader(strings.Join(marks, "\n") + "\n")
		if out, _ := grep.Output(); len(out) != 0 {
			t.Errorf("the login is in\n%s", out)
		}
	}
	gone := func(t *testing.T) {
		t.Helper()
		if h := holders(); len(h) != 0 {
			t.Errorf("still has the login open: %q", h)
		}
		nowhere(t)
		left, _ := filepath.Glob("/run/pt-store/*")
		if images, _ := filepath.Glob(filepath.Join(dataRoot, "build-stores", "*")); len(left)+len(images) != 0 {
			t.Errorf("left: %q %q", left, images)
		}
	}
	// The search finds what is there to find.
	probe := filepath.Join("/run", "login-e2e-probe")
	if err := os.WriteFile(probe, []byte("x"+basic), 0o600); err != nil {
		t.Fatal(err)
	}
	found := exec.Command("grep", "-rlasF", "-D", "skip", "-f", "-", "/run")
	found.Stdin = strings.NewReader(strings.Join(marks, "\n") + "\n")
	out, _ := found.Output()
	_ = os.Remove(probe)
	if strings.TrimSpace(string(out)) != probe {
		t.Fatalf("the search found %q", out)
	}

	images := func() string { out, _ := railpackPodman(launcher, "images", "-aq", "--no-trunc"); return out }
	shared := images()
	token := "https://" + registry + ":5443/token"

	t.Run("a private image", func(t *testing.T) {
		set("")
		why := build("lg-good", "1")
		if why != "" && !strings.Contains(why, "failed boot test") { // where no VM can start
			t.Fatal(why)
		}
		if !there(filepath.Join(dataRoot, "templates", "lg-good", "rootfs.ext4")) {
			t.Error("no rootfs")
		}
		if g := received(); len(g) == 0 || strings.Trim(strings.Join(g, " "), " ") != strings.TrimSpace(strings.Repeat(token+" ", len(g))) {
			t.Errorf("the login went to %q", g)
		}
		if len(asked) != 1 || asked[0] != `{"commandId":"cmd_lg-good"}` {
			t.Errorf("asked %q", asked)
		}
		if now := images(); now != shared {
			t.Errorf("the shared store has other images: %s, was %s", now, shared)
		}
		gone(t)
	})
	for _, c := range []struct{ name, tag, says string }{
		{"wrong", "1", pullRefused + repository + ":1"},
		{"", "gone", pullMissing + repository + ":gone"},
		{"to a third host", "1", pullRefused + repository + ":1"},
		{"to plain http", "1", "no valid https"},
		{"http realm", "1", "no valid https"},
	} {
		t.Run("refused: "+c.name+" "+c.tag, func(t *testing.T) {
			set(c.name)
			if why := build("lg-bad", c.tag); !strings.Contains(why, c.says) {
				t.Errorf("it says %q", why)
			}
			for _, at := range received() {
				if at != token {
					t.Errorf("the login went to %s", at)
				}
			}
			gone(t)
		})
	}
	t.Run("a mirror of the host is asked without it", func(t *testing.T) {
		const conf = "/etc/containers/registries.conf.d/login-e2e.conf"
		if err := os.MkdirAll(filepath.Dir(conf), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(conf, []byte("[[registry]]\nlocation = \""+registry+":5443\"\n[[registry.mirror]]\nlocation = \""+third+":5443\"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		defer os.Remove(conf)
		set("")
		mirrored = 0
		if why := build("lg-mirror", "1"); why != "" && !strings.Contains(why, "failed boot test") {
			t.Error(why)
		}
		if mirrored == 0 {
			t.Error("the mirror was not asked: this shows nothing")
		}
		for _, at := range received() {
			if at != token {
				t.Errorf("the login went to %s", at)
			}
		}
		gone(t)
	})
	halfWay := func(t *testing.T) {
		t.Helper()
		select {
		case <-stalled:
		case <-time.After(40 * time.Second):
			t.Fatal("the pull did not get to a layer")
		}
		if h := holders(); !strings.Contains(strings.Join(h, " "), "podman") {
			t.Errorf("the login is open in %q", h)
		}
		nowhere(t)
	}
	t.Run("in the middle of a pull, and a cancel there", func(t *testing.T) {
		set("stall")
		done := make(chan string, 1)
		go func() { done <- build("lg-cancel", "1") }()
		halfWay(t)
		cancelTemplateBuild("lg-cancel")
		select {
		case why := <-done:
			if why == "" {
				t.Error("built after its cancel")
			}
		case <-time.After(30 * time.Second):
			t.Fatal("the pull outlived its cancel")
		}
		gone(t)
	})
	t.Run("an agent killed in the middle of a pull and started again", func(t *testing.T) {
		set("stall")
		agent := exec.Command(os.Args[0], "-test.run", "^TestRegistryLoginE2E$")
		agent.Env = append(os.Environ(), "PT_LOGIN_E2E_CHILD="+repository+":1", "PT_LOGIN_E2E_CP="+cp.URL)
		var output bytes.Buffer
		agent.Stdout, agent.Stderr = &output, &output
		if err := agent.Start(); err != nil {
			t.Fatal(err)
		}
		halfWay(t)
		_ = agent.Process.Kill()
		_ = agent.Wait()
		// As main does.
		for i := 0; i < 3 && reapOrphanedBuilds("startup") > 0; i++ {
			time.Sleep(200 * time.Millisecond)
		}
		if n := sweepBuildStores(); n != 1 {
			t.Errorf("swept %d", n)
		}
		if marked(output.Bytes()) {
			t.Error("the login is in the agent's log")
		}
		gone(t)
	})
	mu.Lock()
	defer mu.Unlock()
	if said.Len() == 0 || agentLog.Len() == 0 || marked(said.Bytes()) || marked(agentLog.Bytes()) {
		t.Errorf("told the control plane %d bytes, with the login: %v; logged %d, with the login: %v", said.Len(), marked(said.Bytes()), agentLog.Len(), marked(agentLog.Bytes()))
	}
	if strings.Contains(said.String(), "t0ken") || strings.Contains(agentLog.String(), "t0ken") {
		t.Error("the registry's token is in what the agent said")
	}
}
