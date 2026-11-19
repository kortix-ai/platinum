package volimg

import (
	"errors"
	"fmt"
	"testing"

	"github.com/minio/minio-go/v7"
)

// A proxy's HTML 408 reaches minio as a status with no S3 code; the status
// still comes through a wrapped error, so a caller can send the PUT again.
func TestHTTPStatus(t *testing.T) {
	html := minio.ErrorResponse{StatusCode: 408, Message: "<html><body><h1>408 Request Time-out</h1>"}
	for _, c := range []struct {
		err  error
		want int
	}{
		{html, 408},
		{fmt.Errorf("put idx: %w", html), 408},
		{fmt.Errorf("put: %w", &minio.ErrorResponse{StatusCode: 503}), 503},
		{errors.New("connection reset"), 0},
		{nil, 0},
	} {
		if got := HTTPStatus(c.err); got != c.want {
			t.Fatalf("HTTPStatus(%v) = %d, want %d", c.err, got, c.want)
		}
	}
}
