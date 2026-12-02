package metad

import (
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Object operations the format 2 tier and its sweep need beyond the chunk
// calls in s3.go: named keys, ranged reads, HEAD with the object's mtime,
// server-side copy, delete and listing. Keys are relative to the bucket
// (callers add s.Prefix through key helpers in fmt2.go).

// ObjInfo is one listed or HEADed object.
type ObjInfo struct {
	Key   string
	Size  int64
	MTime time.Time
}

// putObject stores body at key; createOnly sends If-None-Match: * and counts
// 412 (already there) as success. It reports whether this PUT created it.
// bodySha is the hex sha256 of body when the caller has it (a pack is named
// by it), so the signature costs no second pass over the body ("" = hash).
func (s *S3) putObject(key string, body []byte, bodySha string, createOnly bool) (bool, error) {
	return s.putObjectH(key, net.Buffers{body}, bodySha, createOnly, &s3Hedge)
}

// putObjectH is putObject with the body in segments (doCtxV), hedging after
// *hedge (s3HedgeAck for a PUT an ack waits on).
func (s *S3) putObjectH(key string, body net.Buffers, bodySha string, createOnly bool, hedge *atomic.Int64) (bool, error) {
	var hdr map[string]string
	if createOnly {
		hdr = map[string]string{"If-None-Match": "*"}
	}
	b, err := hedged(hedge, func(ctx context.Context) ([]byte, error) {
		resp, err := s.doCtxV(ctx, http.MethodPut, key, body, bodySha, hdr)
		if err != nil {
			return nil, err
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		switch resp.StatusCode {
		case 200:
			return []byte{1}, nil
		case 412:
			return []byte{0}, nil
		}
		return nil, &S3Error{Status: resp.StatusCode}
	})
	if err != nil {
		return false, err
	}
	return b[0] == 1, nil
}

// getObject reads key whole (ErrNotFound on 404).
func (s *S3) getObject(key string, limit int64) ([]byte, error) {
	return s.getRange(key, -1, limit)
}

// getRange reads n bytes at off of key (off < 0: the whole object, at most n).
func (s *S3) getRange(key string, off, n int64) ([]byte, error) {
	var hdr map[string]string
	if off >= 0 {
		hdr = map[string]string{"Range": fmt.Sprintf("bytes=%d-%d", off, off+n-1)}
	}
	return hedged(&s3HedgeRead, func(ctx context.Context) ([]byte, error) {
		resp, err := s.doCtx(ctx, http.MethodGet, key, nil, "", hdr)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode == 404 {
			return nil, ErrNotFound
		}
		if resp.StatusCode != 200 && resp.StatusCode != 206 {
			return nil, drainErr(resp)
		}
		b, err := readBody(resp, n)
		if err != nil {
			return nil, err
		}
		if off >= 0 && int64(len(b)) != n {
			return nil, fmt.Errorf("s3: %s range %d+%d: short read %d", key, off, n, len(b))
		}
		return b, nil
	})
}

// getTail reads the last n bytes of key (a pack's footer trailer).
func (s *S3) getTail(key string, n int64) ([]byte, error) {
	return hedged(&s3HedgeRead, func(ctx context.Context) ([]byte, error) {
		resp, err := s.doCtx(ctx, http.MethodGet, key, nil, "", map[string]string{"Range": fmt.Sprintf("bytes=-%d", n)})
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode == 404 {
			return nil, ErrNotFound
		}
		if resp.StatusCode != 200 && resp.StatusCode != 206 {
			return nil, drainErr(resp)
		}
		return io.ReadAll(io.LimitReader(resp.Body, n+1))
	})
}

// head reports whether key exists and its mtime.
func (s *S3) head(key string) (ObjInfo, bool, error) {
	var oi ObjInfo
	b, err := hedged(&s3HedgeRead, func(ctx context.Context) ([]byte, error) {
		resp, err := s.doCtx(ctx, http.MethodHead, key, nil, "", nil)
		if err != nil {
			return nil, err
		}
		resp.Body.Close()
		switch resp.StatusCode {
		case 200:
			t, _ := http.ParseTime(resp.Header.Get("Last-Modified"))
			sz, _ := strconv.ParseInt(resp.Header.Get("Content-Length"), 10, 64)
			return []byte(strconv.FormatInt(t.UnixNano(), 10) + " " + strconv.FormatInt(sz, 10)), nil
		case 404:
			return []byte{}, nil
		}
		return nil, &S3Error{Status: resp.StatusCode}
	})
	if err != nil || len(b) == 0 {
		return oi, false, err
	}
	f := strings.Fields(string(b))
	ns, _ := strconv.ParseInt(f[0], 10, 64)
	oi.Size, _ = strconv.ParseInt(f[1], 10, 64)
	oi.Key, oi.MTime = key, time.Unix(0, ns)
	return oi, true, nil
}

// copyObject copies src to dst inside the bucket (ErrNotFound if src is gone).
func (s *S3) copyObject(src, dst string) error {
	_, err := hedged(&s3Hedge, func(ctx context.Context) ([]byte, error) {
		resp, err := s.doCtx(ctx, http.MethodPut, dst, nil, "", map[string]string{"x-amz-copy-source": "/" + s.Bucket + "/" + uriEncode(src, false)})
		if err != nil {
			return nil, err
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if resp.StatusCode == 404 {
			return nil, ErrNotFound
		}
		// a copy can answer 200 with an error document
		if resp.StatusCode != 200 || strings.Contains(string(b), "<Error>") {
			if strings.Contains(string(b), "NoSuchKey") {
				return nil, ErrNotFound
			}
			return nil, &S3Error{Status: resp.StatusCode, Body: string(b)}
		}
		return nil, nil
	})
	return err
}

// touch moves key's LastModified to now: a copy onto itself that replaces
// its metadata (the block writers' claim, volimg store.go refresh).
// ErrNotFound if it is gone.
func (s *S3) touch(key string) error {
	_, err := hedged(&s3Hedge, func(ctx context.Context) ([]byte, error) {
		resp, err := s.doCtx(ctx, http.MethodPut, key, nil, "", map[string]string{
			"x-amz-copy-source":        "/" + s.Bucket + "/" + uriEncode(key, false),
			"x-amz-metadata-directive": "REPLACE",
			"content-type":             "application/octet-stream",
		})
		if err != nil {
			return nil, err
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if resp.StatusCode == 404 || strings.Contains(string(b), "NoSuchKey") {
			return nil, ErrNotFound
		}
		if resp.StatusCode != 200 || strings.Contains(string(b), "<Error>") {
			return nil, &S3Error{Status: resp.StatusCode, Body: string(b)}
		}
		return nil, nil
	})
	return err
}

// deleteObject removes key (a missing key is success).
func (s *S3) deleteObject(key string) error {
	_, err := hedged(&s3Hedge, func(ctx context.Context) ([]byte, error) {
		resp, err := s.doCtx(ctx, http.MethodDelete, key, nil, "", nil)
		if err != nil {
			return nil, err
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if resp.StatusCode == 204 || resp.StatusCode == 200 || resp.StatusCode == 404 {
			return nil, nil
		}
		return nil, &S3Error{Status: resp.StatusCode}
	})
	return err
}

type listResult struct {
	Contents []struct {
		Key          string `xml:"Key"`
		Size         int64  `xml:"Size"`
		LastModified string `xml:"LastModified"`
	} `xml:"Contents"`
	IsTruncated           bool   `xml:"IsTruncated"`
	NextContinuationToken string `xml:"NextContinuationToken"`
}

// list calls fn for every object whose key starts with prefix (bucket
// relative), a page of up to 1000 at a time. Any error ends the listing.
func (s *S3) list(prefix string, fn func(ObjInfo) error) error {
	token := ""
	for {
		q := url.Values{"list-type": {"2"}, "prefix": {prefix}, "max-keys": {"1000"}}
		if token != "" {
			q.Set("continuation-token", token)
		}
		var lr listResult
		var lastErr error
		for try := 0; try < 5; try++ {
			lastErr = s.listPage(q, &lr)
			if lastErr == nil || !retryable(lastErr) {
				break
			}
			time.Sleep(backoff(try))
		}
		if lastErr != nil {
			return lastErr
		}
		for _, c := range lr.Contents {
			t, err := time.Parse(time.RFC3339Nano, c.LastModified)
			if err != nil {
				return fmt.Errorf("s3 list: %s: bad LastModified %q", c.Key, c.LastModified)
			}
			if err := fn(ObjInfo{Key: c.Key, Size: c.Size, MTime: t}); err != nil {
				return err
			}
		}
		if !lr.IsTruncated {
			return nil
		}
		if lr.NextContinuationToken == "" {
			return fmt.Errorf("s3 list: truncated page without a continuation token")
		}
		token = lr.NextContinuationToken
	}
}

func (s *S3) listPage(q url.Values, lr *listResult) error {
	u, err := url.Parse(s.Endpoint + "/" + s.Bucket)
	if err != nil {
		return err
	}
	u.RawQuery = q.Encode()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return err
	}
	s.sign(req, emptySha)
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return drainErr(resp)
	}
	return xml.NewDecoder(io.LimitReader(resp.Body, 64<<20)).Decode(lr)
}

// readBody reads at most n bytes of resp (n+1 to detect a longer one) into
// one buffer of the announced length: io.ReadAll grows by doubling, so a
// 9 MiB pack left a 16 MiB buffer behind it (pinned by every frame sliced
// from it) and ~2x its size in garbage on the way.
func readBody(resp *http.Response, n int64) ([]byte, error) {
	cl := resp.ContentLength
	if cl < 0 || cl > n {
		return io.ReadAll(io.LimitReader(resp.Body, n+1))
	}
	b := make([]byte, cl)
	if _, err := io.ReadFull(resp.Body, b); err != nil {
		return nil, err
	}
	return b, nil
}
