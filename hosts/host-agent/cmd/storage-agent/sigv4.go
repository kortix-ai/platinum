package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// Callers authenticate with SigV4 against a LOCAL identity, not the provider's.
//
// Why SigV4 and not mTLS: the caller here is a JuiceFS client, which already
// speaks S3 and already carries an access-key/secret pair for it, so this costs
// the consumer one configuration line and no new machinery. mTLS would need a
// per-host certificate lifecycle for a client whose S3 backend does not expose
// client-certificate configuration, and — the deciding point — a TLS client
// certificate authenticates the connection, while SigV4 authenticates each
// request against its own method, path, query and signed headers. A node that
// re-signs every request with a provider credential should be verifying the
// request, not the pipe.
//
// The credential boundary is the same one shared_volume_write_gateway.go draws:
// the caller's identity is generated at enrollment and is useless anywhere but
// this socket, the provider credential is read from a private file into this
// process and never appears in a request, a response, a log line, or argv, and
// there is no code path that copies an inbound Authorization header outward.

func (p *proxy) verifySigV4(r *http.Request) error {
	if len(r.Header.Values("Authorization")) != 1 || len(r.Header.Values("X-Amz-Date")) != 1 || len(r.Header.Values("X-Amz-Content-Sha256")) != 1 {
		return errors.New("ambiguous signed headers")
	}
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") {
		return errors.New("missing auth")
	}
	fields := map[string]string{}
	for _, part := range strings.Split(strings.TrimPrefix(auth, "AWS4-HMAC-SHA256 "), ",") {
		name, value, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			return errors.New("auth")
		}
		if _, exists := fields[name]; exists {
			return errors.New("duplicate auth field")
		}
		fields[name] = value
	}
	credential, signed, signature := fields["Credential"], fields["SignedHeaders"], fields["Signature"]
	bits := strings.Split(credential, "/")
	if len(bits) != 5 ||
		subtle.ConstantTimeCompare([]byte(bits[0]), []byte(p.cfg.local.AccessKey)) != 1 ||
		bits[2] != p.cfg.upstreamRegion || bits[3] != "s3" || bits[4] != "aws4_request" {
		return errors.New("credential")
	}
	amzDate := r.Header.Get("X-Amz-Date")
	if len(amzDate) < 8 || bits[1] != amzDate[:8] {
		return errors.New("credential date")
	}
	date, err := time.Parse("20060102T150405Z", amzDate)
	if err != nil || p.now().Sub(date) > 15*time.Minute || date.Sub(p.now()) > 5*time.Minute {
		return errors.New("date")
	}
	canonicalHeaders, err := canonicalHeaders(r, signed)
	if err != nil {
		return err
	}
	payload := r.Header.Get("X-Amz-Content-Sha256")
	if payload != "UNSIGNED-PAYLOAD" && !isHexSHA256(payload) {
		return errors.New("payload hash")
	}
	canonical := strings.Join([]string{r.Method, canonicalPath(r.URL), canonicalQuery(r.URL), canonicalHeaders, signed, payload}, "\n")
	scope := strings.Join(bits[1:], "/")
	stringToSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex([]byte(canonical))
	key := hmacSHA256([]byte("AWS4"+p.cfg.local.SecretKey), []byte(bits[1]))
	key = hmacSHA256(key, []byte(bits[2]))
	key = hmacSHA256(key, []byte(bits[3]))
	key = hmacSHA256(key, []byte("aws4_request"))
	expected := hex.EncodeToString(hmacSHA256(key, []byte(stringToSign)))
	if subtle.ConstantTimeCompare([]byte(expected), []byte(signature)) != 1 {
		return errors.New("signature")
	}
	return nil
}

func canonicalHeaders(r *http.Request, signed string) (string, error) {
	if signed == "" {
		return "", fmt.Errorf("headers")
	}
	previous := ""
	var b strings.Builder
	for _, name := range strings.Split(signed, ";") {
		name = strings.ToLower(name)
		if name == "" || name <= previous {
			return "", fmt.Errorf("headers")
		}
		previous = name
		var values []string
		if name == "host" {
			values = []string{r.Host}
		} else {
			values = r.Header.Values(name)
		}
		if len(values) == 0 {
			return "", fmt.Errorf("signed header missing")
		}
		normalized := make([]string, len(values))
		for i, v := range values {
			normalized[i] = strings.Join(strings.Fields(v), " ")
		}
		b.WriteString(name)
		b.WriteByte(':')
		b.WriteString(strings.Join(normalized, ","))
		b.WriteByte('\n')
	}
	return b.String(), nil
}

func canonicalPath(u *url.URL) string {
	if p := u.EscapedPath(); p != "" {
		return p
	}
	return "/"
}

func canonicalQuery(u *url.URL) string {
	parts := make([]string, 0)
	for key, values := range u.Query() {
		if len(values) == 0 {
			values = []string{""}
		}
		for _, value := range values {
			parts = append(parts, awsEscape(key)+"="+awsEscape(value))
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, "&")
}

func awsEscape(v string) string { return strings.ReplaceAll(url.QueryEscape(v), "+", "%20") }

func sha256Hex(v []byte) string { sum := sha256.Sum256(v); return hex.EncodeToString(sum[:]) }

func hmacSHA256(key, value []byte) []byte {
	h := hmac.New(sha256.New, key)
	_, _ = h.Write(value)
	return h.Sum(nil)
}

func isHexSHA256(v string) bool {
	if len(v) != 64 {
		return false
	}
	_, err := hex.DecodeString(v)
	return err == nil
}
