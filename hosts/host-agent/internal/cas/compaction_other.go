//go:build !linux

package cas

import (
	"context"
	"errors"
)

func lowerCompactionIOPriority() (bool, func()) { return false, nil }

func compactTemplateFile(context.Context, string, func() (bool, func())) (compactionResult, error) {
	return compactionResult{extentsBefore: -1, extentsAfter: -1, skipped: "unsupported_platform"}, nil
}

func templateFileExtents(string) (int, error) {
	return 0, errors.New("unsupported platform")
}
