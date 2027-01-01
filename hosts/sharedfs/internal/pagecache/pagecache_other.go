//go:build !linux

package pagecache

import "os"

func drop(*os.File, int64, int64) {}

func writeBehind(*os.File, int64) {}
