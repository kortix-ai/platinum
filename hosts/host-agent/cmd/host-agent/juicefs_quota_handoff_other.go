//go:build !linux

package main

import "errors"

func juicefsQuotaHandoffMountAbsence(string, string) error {
	return errors.New("JuiceFS handoff requires Linux mount proof")
}
