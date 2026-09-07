//go:build !linux

package main

import "errors"

func juicefsFlushGhostExportForSandboxDelete(juicefsAttachmentMeta, string, error) error {
	return errors.New("JuiceFS ghost export flush requires Linux")
}
