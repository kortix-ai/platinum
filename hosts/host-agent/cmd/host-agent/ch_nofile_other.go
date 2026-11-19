//go:build !linux

package main

import "errors"

var errNofileUnsupported = errors.New("prlimit is linux-only")

func readNofile(pid int) (nofileLimit, error) { return nofileLimit{}, errNofileUnsupported }

func ensureNofile(pid int, want uint64) (before, after nofileLimit, changed bool, err error) {
	return nofileLimit{}, nofileLimit{}, false, errNofileUnsupported
}
