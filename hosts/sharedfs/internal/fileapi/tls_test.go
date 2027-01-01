package fileapi

import (
	"bytes"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// tlsRig: metad on -tls require and the file API as `metad -files` runs it:
// to metad over loopback TLS pinned to metad's own certificate, and served
// on a listener wrapped the same way (the control plane's https:// leg).
func tlsRig(t *testing.T, apiTLS bool) (s *metad.Server, base string, hc *http.Client) {
	t.Helper()
	dir := t.TempDir()
	if _, err := sfstls.MakeCert(dir, time.Now()); err != nil {
		t.Fatal(err)
	}
	srv, cert, err := sfstls.LoadServer(dir)
	if err != nil {
		t.Fatal(err)
	}
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	cfg.TLSMode, cfg.TLS, cfg.TLSCert, cfg.TLSFiles = sfstls.Require, srv, cert, &sfstls.Stats{}
	if s, err = metad.New(cfg, metad.NewMemKV()); err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(s.WrapTLS(ol, hl))
	fc := Config{Metad: ol.Addr().String(), MetadHTTP: hl.Addr().String(), Token: testToken, Cache: t.TempDir(), Idle: time.Minute}
	if apiTLS {
		fc.TLS = sfstls.FixedPins(cert)
	}
	api, err := New(fc)
	if err != nil {
		t.Fatal(err)
	}
	fl, _ := net.Listen("tcp", "127.0.0.1:0")
	hs := &http.Server{Handler: api.Handler()}
	go hs.Serve(metad.FilesListen(fl, cfg))
	t.Cleanup(func() { hs.Close(); api.Close(); s.Close() })
	return s, "https://" + fl.Addr().String(), &http.Client{Timeout: 30 * time.Second,
		Transport: &http.Transport{TLSClientConfig: sfstls.PinConfig([]*x509.Certificate{cert}...)}}
}

func tlsCall(t *testing.T, hc *http.Client, method, u string, body []byte) (int, []byte) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, _ := http.NewRequest(method, u, rd)
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := hc.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, b
}

// A metad that requires TLS serves its file API: writes (through the API's
// writer client: ops and chunk PUTs), reads (read-only sessions, chunk
// GETs) and the API's own port all run over TLS, none in plaintext.
func TestFilesAPIOverTLS(t *testing.T) {
	s, base, hc := tlsRig(t, true)
	big := randBytes(2*wire2.ChunkSize + 77)
	for _, f := range []struct {
		path string
		data []byte
	}{{"/small.txt", []byte("hello over tls")}, {"/d/big.bin", big}} {
		q := url.Values{"path": {f.path}, "mkdirs": {"1"}}
		if st, b := tlsCall(t, hc, "PUT", base+"/v1/volumes/vt/file?"+q.Encode(), f.data); st/100 != 2 {
			t.Fatalf("PUT %s: %d %s", f.path, st, b)
		}
		st, got := tlsCall(t, hc, "GET", base+"/v1/volumes/vt/read?"+url.Values{"path": {f.path}}.Encode(), nil)
		if st != 200 || !bytes.Equal(got, f.data) {
			t.Fatalf("GET %s: %d, %d of %d bytes", f.path, st, len(got), len(f.data))
		}
	}
	tl := s.Stats()["tls"].(map[string]any)
	ops, chunks, files := tl["ops"].(map[string]int64), tl["http"].(map[string]int64), tl["files"].(map[string]int64)
	if ops["tls"] < 2 || chunks["tls"] < 1 || files["tls"] < 1 || ops["plain_refused"]+chunks["plain_refused"]+files["plain_refused"] != 0 {
		t.Fatalf("tls stats %v", tl)
	}
	// and the API's own port refuses plaintext under require
	resp, err := http.Get(strings.Replace(base, "https://", "http://", 1) + "/healthz")
	if err == nil {
		resp.Body.Close()
		if resp.StatusCode != 426 {
			t.Fatalf("plaintext /healthz: %d", resp.StatusCode)
		}
	}
}

// Without the loopback pin, the same API cannot reach a metad that
// requires TLS: it fails its calls rather than sending them in clear.
func TestFilesAPIWithoutTLSRefusedByRequire(t *testing.T) {
	s, base, hc := tlsRig(t, false)
	q := url.Values{"path": {"/x"}, "mkdirs": {"1"}}
	if st, _ := tlsCall(t, hc, "PUT", base+"/v1/volumes/vt/file?"+q.Encode(), []byte("x")); st/100 == 2 {
		t.Fatal("a plaintext file API wrote through a metad on require")
	}
	if n := s.Stats()["tls"].(map[string]any)["ops"].(map[string]int64)["plain_refused"]; n < 1 {
		t.Fatalf("plain_refused %d", n)
	}
}
