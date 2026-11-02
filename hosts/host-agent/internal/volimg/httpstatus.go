package volimg

import (
	"errors"

	"github.com/minio/minio-go/v7"
)

// HTTPStatus is the HTTP status of a failed S3 request (a proxy's HTML 408
// too), or 0 when err carries none.
func HTTPStatus(err error) int {
	var r minio.ErrorResponse
	if errors.As(err, &r) {
		return r.StatusCode
	}
	var rp *minio.ErrorResponse
	if errors.As(err, &rp) && rp != nil {
		return rp.StatusCode
	}
	return 0
}
