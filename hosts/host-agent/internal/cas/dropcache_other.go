//go:build !linux

package cas

import "os"

func dropReadCache(*os.File, int64, int64) {}
