//go:build linux

package main

import (
	"errors"
	"os"
	"path/filepath"
)

// The caller holds the marker attachment lock through this proof and unlink.
// This is read-only: a namespace delete never stops a possibly live guest or
// transport simply because an older agent lost its local attachment JSON.
func juicefsProveRWMarkerTransportAbsent(marker juicefsRWAttachmentMarker) error {
	if _, active := juicefsVolumes.Load(marker.AttachmentID); active {
		return errors.New("JuiceFS stale writer marker still has an active attachment")
	}
	if _, err := readJuiceFSAttachmentState(marker.AttachmentID); !os.IsNotExist(err) {
		return errors.New("JuiceFS stale writer marker still has durable or uncertain attachment evidence")
	}
	if err := juicefsProveAttachmentScopeAbsent(marker.AttachmentID); err != nil {
		return errors.New("JuiceFS stale writer marker has a live or uncertain daemon scope")
	}
	export := filepath.Join(juicefsAttachmentRoot, marker.AttachmentID, "export")
	if _, _, mounted, err := juicefsAttachmentExportMountState(export); err != nil || mounted {
		return errors.New("JuiceFS stale writer marker has a live or uncertain bind export")
	}
	vmsMu.Lock()
	vm := vms[marker.SandboxID]
	api := ""
	if vm != nil {
		api = vm.apiSock
	}
	vmsMu.Unlock()
	if api == "" {
		if !juicefsDetachSandboxAbsent(marker.SandboxID) {
			return errors.New("JuiceFS stale writer marker guest absence cannot be proven")
		}
		return nil
	}
	if present, err := juicefsCHDevicePresent(api, marker.AttachmentID); err != nil || present {
		return errors.New("JuiceFS stale writer marker device absence cannot be proven")
	}
	return nil
}
