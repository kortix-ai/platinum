//go:build !linux

package main

import "errors"

func juicefsFlushGhostExportForSandboxDelete(juicefsAttachmentMeta, string, error) error {
	return errors.New("JuiceFS ghost export flush requires Linux")
}

func juicefsFlushGhostExportForRetainedDetach(_ *juicefsVolumeMount, _ juicefsDetachRequest, original error) error {
	return original
}
