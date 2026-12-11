//go:build !linux

package main

import (
	"context"
	"errors"
)

func scanMain(ctx context.Context, in, out string, workers int) error {
	return errors.New("scan runs on a Linux host (it reads volumes with the host's volimg)")
}
