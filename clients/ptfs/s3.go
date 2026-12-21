package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Large files go up as multipart uploads through the volume S3 API
// (apps/api/src/api/volumeS3.ts), which is a translator onto the same files
// API: the parts wait in the control plane's object storage and the
// completion writes the file once, from the inside. One PUT of a whole file
// has to finish within the edge's limits (its body cap and its wait for an
// answer), which a large file on a slow uplink does not; a part does.

const (
	multipartMin = 8 << 20 // files above this go up in parts (as `pt vol cp` does)
	partSize     = 8 << 20
	partsAtOnce  = 4
)

type s3Cred struct {
	AccessKeyID string `json:"access_key_id"`
	Secret      string `json:"secret_access_key"`
	Endpoint    string `json:"endpoint"`
	Region      string `json:"region"`
}

// s3State: the S3 credential of the key, fetched once; off once the API
// says it cannot take multipart uploads (then a whole PUT is all there is).
type s3State struct {
	mu   sync.Mutex
	cred *s3Cred
	off  bool
}

func (a *API) s3Cred(ctx context.Context) (*s3Cred, error) {
	a.s3.mu.Lock()
	defer a.s3.mu.Unlock()
	if a.s3.off {
		return nil, errNoMultipart
	}
	if a.s3.cred != nil {
		return a.s3.cred, nil
	}
	var c s3Cred
	if _, err := a.call(ctx, "POST", a.base+"/v1/volumes/s3-credentials", jsonHdr(), jsonBody(map[string]any{}), &c); err != nil {
		return nil, err
	}
	if c.AccessKeyID == "" || c.Secret == "" {
		return nil, errors.New("the API answered no S3 credential")
	}
	if c.Endpoint == "" {
		c.Endpoint = a.base + "/v1/s3"
	}
	if c.Region == "" {
		c.Region = "auto"
	}
	a.s3.cred = &c
	return &c, nil
}

var errNoMultipart = errors.New("this API takes no multipart uploads")

// awsEncode is RFC 3986 encoding as SigV4 wants it (the API's sigv4.ts).
func awsEncode(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if 'A' <= c && c <= 'Z' || 'a' <= c && c <= 'z' || '0' <= c && c <= '9' || c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// objectPath is the encoded request path of a volume file: <endpoint
// path>/<bucket>/<key>, each segment encoded once.
func objectPath(endpointPath, bucket, file string) string {
	segs := strings.Split(strings.TrimPrefix(file, "/"), "/")
	for i, s := range segs {
		segs[i] = awsEncode(s)
	}
	return strings.TrimRight(endpointPath, "/") + "/" + awsEncode(bucket) + "/" + strings.Join(segs, "/")
}

func canonicalQuery(q url.Values) string {
	var parts []string
	for k, vs := range q {
		for _, v := range vs {
			parts = append(parts, awsEncode(k)+"="+awsEncode(v))
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, "&")
}

func hmacSHA(key []byte, s string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(s))
	return m.Sum(nil)
}

// signV4 signs req (whose URL path is already encoded, in Opaque) with
// SigV4, payload unsigned: the API checks host, x-amz-date and
// x-amz-content-sha256.
func signV4(req *http.Request, c *s3Cred, encPath string, q url.Values, now time.Time) {
	amzDate := now.UTC().Format("20060102T150405Z")
	day := amzDate[:8]
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := "host;"
	headers := "host:" + req.URL.Host + "\n"
	for _, key := range []string{"if-match", "if-none-match"} {
		if value := req.Header.Get(key); value != "" {
			signed += key + ";"
			headers += key + ":" + value + "\n"
		}
	}
	signed += "x-amz-content-sha256;x-amz-date"
	canon := strings.Join([]string{
		req.Method, encPath, canonicalQuery(q),
		headers + "x-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:" + amzDate + "\n",
		signed, "UNSIGNED-PAYLOAD",
	}, "\n")
	sum := sha256.Sum256([]byte(canon))
	scope := day + "/" + c.Region + "/s3/aws4_request"
	toSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + hex.EncodeToString(sum[:])
	k := hmacSHA([]byte("AWS4"+c.Secret), day)
	k = hmacSHA(k, c.Region)
	k = hmacSHA(k, "s3")
	k = hmacSHA(k, "aws4_request")
	sig := hex.EncodeToString(hmacSHA(k, toSign))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+c.AccessKeyID+"/"+scope+", SignedHeaders="+signed+", Signature="+sig)
}

var (
	reS3Code = regexp.MustCompile(`<Code>([^<]*)</Code>`)
	reS3Msg  = regexp.MustCompile(`<Message>([^<]*)</Message>`)
)

// s3ErrCode reads an S3 error document as a files-API code where one maps.
func s3ErrCode(b []byte) (code, msg string) {
	m := reS3Code.FindSubmatch(b)
	if m == nil {
		return "", ""
	}
	if mm := reS3Msg.FindSubmatch(b); mm != nil {
		msg = string(mm[1])
	}
	switch string(m[1]) {
	case "PreconditionFailed":
		return "precondition_failed", msg
	case "QuotaExceeded":
		return "quota_exceeded", msg
	case "EntityTooLarge":
		return "file_too_large", msg
	case "NoSuchBucket":
		return "volume_not_found", msg
	case "AccessDenied":
		return "insufficient_scope", msg
	case "NotImplemented":
		return "not_found", msg
	}
	return "s3_" + string(m[1]), msg
}

// s3Call sends one signed request on the volume's object and returns its
// answer's body (a 2xx); hdrOut, when set, receives the answer's headers.
func (a *API) s3Call(ctx context.Context, c *s3Cred, method, file string, q url.Values, b body, hdrOut *http.Header, cond string) ([]byte, error) {
	ep, err := url.Parse(c.Endpoint)
	if err != nil {
		return nil, err
	}
	enc := objectPath(ep.Path, a.volume, file)
	u := ep.Scheme + "://" + ep.Host + enc + "?" + canonicalQuery(q)
	resp, _, err := a.doPaced(ctx, a.bulk, method, u, nil, b, func(r *http.Request) {
		if cond == "absent" {
			r.Header.Set("If-None-Match", "*")
		} else if cond != "" {
			r.Header.Set("If-Match", `"`+cond+`"`)
		}
		r.URL.Opaque = enc // sent exactly as signed
		signV4(r, c, enc, q, time.Now())
	})
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if hdrOut != nil {
		*hdrOut = resp.Header
	}
	// A slow completion answers 200 at once and its outcome at the end.
	if bytes.Contains(out, []byte("<Error>")) {
		code, msg := s3ErrCode(out)
		return nil, &APIError{Status: 500, Code: code, Msg: msg}
	}
	return out, nil
}

var (
	reUploadID = regexp.MustCompile(`<UploadId>([^<]+)</UploadId>`)
	reETag     = regexp.MustCompile(`<ETag>([^<]+)</ETag>`)
)

func unquote(s string) string {
	return strings.Trim(strings.ReplaceAll(strings.ReplaceAll(s, "&quot;", `"`), "&#34;", `"`), `"`)
}

// PutMultipart writes a whole file of `size` bytes in parts, read with
// section(off, n). It answers errNoMultipart when the API cannot take
// one (the caller then sends one PUT).
func (a *API) PutMultipart(ctx context.Context, path string, size int64, section func(off, n int64) io.Reader, o PutOpts) (*Written, error) {
	c, err := a.s3Cred(ctx)
	if err != nil {
		// No credential (an API without the S3 API, a key that cannot have
		// one): one whole PUT, which says what is wrong if anything is.
		var ae *APIError
		if errors.As(err, &ae) && ae.Status >= 400 && ae.Status < 500 {
			a.s3.mu.Lock()
			a.s3.off = true
			a.s3.mu.Unlock()
		}
		return nil, errNoMultipart
	}
	b, err := a.s3Call(ctx, c, "POST", path, url.Values{"uploads": {""}}, func() (io.Reader, int64, error) { return http.NoBody, 0, nil }, nil, "")
	if err != nil {
		var ae *APIError
		if errors.As(err, &ae) && (ae.Status == 503 || ae.Status == 501 || ae.Code == "not_found") {
			// no staging storage behind this API: whole PUTs only, from now on
			a.s3.mu.Lock()
			a.s3.off = true
			a.s3.mu.Unlock()
			return nil, errNoMultipart
		}
		return nil, err
	}
	m := reUploadID.FindSubmatch(b)
	if m == nil {
		return nil, fmt.Errorf("multipart: no UploadId in %q", b)
	}
	id := string(m[1])
	abort := func() {
		_, _ = a.s3Call(context.Background(), c, "DELETE", path, url.Values{"uploadId": {id}}, nil, nil, "")
	}
	n := int((size + partSize - 1) / partSize)
	etags := make([]string, n)
	errs := make(chan error, n)
	sem := make(chan struct{}, partsAtOnce)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		off := int64(i) * partSize
		ln := min(int64(partSize), size-off)
		wg.Add(1)
		sem <- struct{}{}
		go func(i int) {
			defer wg.Done()
			defer func() { <-sem }()
			var h http.Header
			_, err := a.s3Call(ctx, c, "PUT", path, url.Values{"partNumber": {strconv.Itoa(i + 1)}, "uploadId": {id}},
				func() (io.Reader, int64, error) { return section(off, ln), ln, nil }, &h, "")
			if err != nil {
				errs <- fmt.Errorf("part %d: %w", i+1, err)
				return
			}
			etags[i] = unquote(h.Get("ETag"))
		}(i)
	}
	wg.Wait()
	close(errs)
	if err := <-errs; err != nil {
		abort()
		return nil, err
	}
	var x strings.Builder
	x.WriteString("<CompleteMultipartUpload>")
	for i, e := range etags {
		fmt.Fprintf(&x, "<Part><PartNumber>%d</PartNumber><ETag>&quot;%s&quot;</ETag></Part>", i+1, e)
	}
	x.WriteString("</CompleteMultipartUpload>")
	doc := []byte(x.String())
	b, err = a.s3Call(ctx, c, "POST", path, url.Values{"uploadId": {id}}, func() (io.Reader, int64, error) { return bytes.NewReader(doc), int64(len(doc)), nil }, nil, o.Cond)
	if err != nil {
		abort()
		return nil, err
	}
	m = reETag.FindSubmatch(b)
	if m == nil {
		return nil, fmt.Errorf("multipart: no ETag in the completion %q", b)
	}
	w := &Written{Version: unquote(string(m[1])), Size: size, Path: path}
	// An S3 write carries no mode or mtime: set them as a chmod would.
	if (o.Mode != 0 && o.Mode != 0o644) || o.MtimeMs > 0 {
		sw, err := a.SetAttr(ctx, path, o.Mode, o.MtimeMs)
		if err != nil && errnoOf(err) != syscall.ENOTSUP { // an API without attributes keeps the bytes
			return nil, err
		}
		if sw != nil {
			w.Stamp = sw.Stamp
		}
	}
	if w.Stamp == "" {
		if w.Stamp, err = a.Head(ctx); err != nil {
			return nil, err
		}
	}
	return w, nil
}
