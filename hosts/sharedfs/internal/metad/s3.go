package metad

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync/atomic"
	"time"
)

// S3 is a minimal S3 client: path-style URLs, SigV4 over plain net/http.
// Enough for the format 2 tier and its sweep (s3obj.go) and bucket create;
// works against any S3-compatible endpoint (config only).
type S3 struct {
	Endpoint string // http(s)://host:port
	Region   string
	Bucket   string
	Prefix   string // key prefix inside the bucket
	Access   string
	Secret   string
	client   *http.Client
}

func NewS3(endpoint, region, bucket, prefix, access, secret string) (*S3, error) {
	if endpoint == "" || bucket == "" || access == "" || secret == "" {
		return nil, errors.New("s3: endpoint, bucket and credentials are required")
	}
	if region == "" {
		region = "us-east-1"
	}
	tr := &http.Transport{
		DialContext:         (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConns:        2 * s3PutSlots,
		MaxIdleConnsPerHost: s3PutSlots, // the upload's PUTs reuse theirs
		IdleConnTimeout:     90 * time.Second,
	}
	return &S3{Endpoint: strings.TrimRight(endpoint, "/"), Region: region, Bucket: bucket, Prefix: prefix,
		Access: access, Secret: secret, client: &http.Client{Transport: tr, Timeout: 120 * time.Second}}, nil
}

// S3Error carries the HTTP status of a failed request.
type S3Error struct {
	Status int
	Body   string
}

func (e *S3Error) Error() string { return fmt.Sprintf("s3: %d %s", e.Status, e.Body) }

func hmacSHA(key []byte, s string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(s))
	return m.Sum(nil)
}

func uriEncode(s string, slash bool) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' || (c == '/' && !slash) {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// sign adds SigV4 headers. payloadSha is the hex sha256 of the body.
func (s *S3) sign(req *http.Request, payloadSha string) {
	now := time.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	day := now.Format("20060102")
	req.Header.Set("x-amz-date", amzDate)
	req.Header.Set("x-amz-content-sha256", payloadSha)
	host := req.URL.Host
	req.Host = host

	names := []string{"host"}
	vals := map[string]string{"host": host}
	for k, v := range req.Header {
		lk := strings.ToLower(k)
		if lk == "x-amz-date" || lk == "x-amz-content-sha256" || lk == "if-none-match" || lk == "content-type" || strings.HasPrefix(lk, "x-amz-") {
			names = append(names, lk)
			vals[lk] = strings.TrimSpace(strings.Join(v, ","))
		}
	}
	sort.Strings(names)
	var ch strings.Builder
	for _, n := range names {
		ch.WriteString(n + ":" + vals[n] + "\n")
	}
	signed := strings.Join(names, ";")
	q := req.URL.Query()
	qk := make([]string, 0, len(q))
	for k := range q {
		qk = append(qk, k)
	}
	sort.Strings(qk)
	var cq []string
	for _, k := range qk {
		for _, v := range q[k] {
			cq = append(cq, uriEncode(k, true)+"="+uriEncode(v, true))
		}
	}
	canon := strings.Join([]string{req.Method, uriEncode(req.URL.Path, false), strings.Join(cq, "&"), ch.String(), signed, payloadSha}, "\n")
	scope := day + "/" + s.Region + "/s3/aws4_request"
	h := sha256.Sum256([]byte(canon))
	sts := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + hex.EncodeToString(h[:])
	k := hmacSHA([]byte("AWS4"+s.Secret), day)
	k = hmacSHA(k, s.Region)
	k = hmacSHA(k, "s3")
	k = hmacSHA(k, "aws4_request")
	sig := hex.EncodeToString(hmacSHA(k, sts))
	req.Header.Set("Authorization", fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s", s.Access, scope, signed, sig))
}

const emptySha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

// Hedged chunk requests. The store sometimes holds a request for 30 s
// while others on fresh connections answer at once. A chunk request (PUT,
// GET, HEAD) with no answer after s3Hedge gets one more attempt alongside
// it, and the first answer wins (PUT is create-only, so both landing is
// harmless). Reads (GET, HEAD) hedge sooner, after s3HedgeRead: a 1 MiB
// GET answers in well under a second, and a reader streaming a file waits
// on each one (a held GET cost a cold 512 MiB read 10-30 s). The slow attempt is never cut, so a healthy request on a
// congested uplink just finishes; at most s3HedgeMax hedges run at once,
// so real congestion is not doubled into a storm.
//
// A PUT a client's ack waits on (-durability s3) hedges after s3HedgeAck: an
// fsync waits for its slowest chunk, and a 1 MiB PUT answers in ~60 ms (p99
// ~0.5 s at 64 in flight), so a held one cost the fsync up to the full 10 s.
var s3Hedge, s3HedgeRead, s3HedgeAck atomic.Int64 // ns

const s3HedgeMax = 16

var s3HedgeSlots = make(chan struct{}, s3HedgeMax)

func init() {
	s3Hedge.Store(int64(10 * time.Second))
	s3HedgeRead.Store(int64(time.Second))
	s3HedgeAck.Store(int64(time.Second))
}

type s3Res struct {
	b   []byte
	err error
}

// hedged runs fn, and fn again after the delay in after without an answer (if a hedge
// slot is free); it returns the first success, else the last error. The
// loser's context is cancelled once a winner is known.
func hedged(after *atomic.Int64, fn func(ctx context.Context) ([]byte, error)) ([]byte, error) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	out := make(chan s3Res, 2)
	run := func() {
		b, err := fn(ctx)
		out <- s3Res{b, err}
	}
	go run()
	n := 1
	t := time.NewTimer(time.Duration(after.Load()))
	defer t.Stop()
	var last error
	for n > 0 {
		select {
		case r := <-out:
			n--
			if r.err == nil {
				return r.b, nil
			}
			last = r.err
			if errors.Is(r.err, ErrNotFound) {
				return nil, r.err
			}
		case <-t.C:
			select {
			case s3HedgeSlots <- struct{}{}:
				n++
				s3Hedges.Add(1)
				go func() { defer func() { <-s3HedgeSlots }(); run() }()
			default:
			}
		}
	}
	return nil, last
}

// s3Hedges counts hedge attempts started (stats).
var s3Hedges atomic.Int64

func (s *S3) do(method, key string, body []byte, bodySha string, hdr map[string]string) (*http.Response, error) {
	return s.doCtx(context.Background(), method, key, body, bodySha, hdr)
}

func (s *S3) doCtx(ctx context.Context, method, key string, body []byte, bodySha string, hdr map[string]string) (*http.Response, error) {
	if body == nil {
		return s.doCtxV(ctx, method, key, nil, bodySha, hdr)
	}
	return s.doCtxV(ctx, method, key, net.Buffers{body}, bodySha, hdr)
}

// doCtxV is doCtx with the body in segments, sent in order without being
// joined (a pack's frames are its chunks' own bytes: FinishParts).
func (s *S3) doCtxV(ctx context.Context, method, key string, body net.Buffers, bodySha string, hdr map[string]string) (*http.Response, error) {
	u := s.Endpoint + "/" + s.Bucket
	if key != "" {
		u += "/" + key
	}
	pu, err := url.Parse(u)
	if err != nil {
		return nil, err
	}
	var n int64
	for _, b := range body {
		n += int64(len(b))
	}
	// each attempt (and a redirect) reads its own copy of the segment list
	open := func() io.ReadCloser { bs := append(net.Buffers(nil), body...); return io.NopCloser(&bs) }
	req, err := http.NewRequestWithContext(ctx, method, pu.String(), open())
	if err != nil {
		return nil, err
	}
	req.ContentLength = n
	if n > 0 {
		req.GetBody = func() (io.ReadCloser, error) { return open(), nil }
	} else {
		req.Body = http.NoBody
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	if bodySha == "" {
		h := sha256.New()
		for _, b := range body {
			h.Write(b)
		}
		bodySha = hex.EncodeToString(h.Sum(nil))
	}
	s.sign(req, bodySha)
	return s.client.Do(req)
}

func drainErr(resp *http.Response) error {
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	resp.Body.Close()
	return &S3Error{Status: resp.StatusCode, Body: strings.TrimSpace(string(b))}
}

// EnsureBucket creates the bucket if missing (test convenience).
func (s *S3) EnsureBucket() error {
	resp, err := s.do(http.MethodHead, "", nil, "", nil)
	if err != nil {
		return err
	}
	resp.Body.Close()
	if resp.StatusCode == 200 {
		return nil
	}
	resp, err = s.do(http.MethodPut, "", nil, "", nil)
	if err != nil {
		return err
	}
	if resp.StatusCode == 200 || resp.StatusCode == 409 {
		resp.Body.Close()
		return nil
	}
	return drainErr(resp)
}

// retryable: network errors, 5xx, 429, 405 (seen from some gateways under load), 408.
func retryable(err error) bool {
	var se *S3Error
	if errors.As(err, &se) {
		return se.Status >= 500 || se.Status == 429 || se.Status == 405 || se.Status == 408
	}
	return !errors.Is(err, ErrNotFound)
}
