package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// Which volume disks a VM has, or the memory image of one.
//
// A disk leaves a running VM in two steps. The hypervisor takes the removal: its config
// names the disk no more, and it tells the guest to let go. Only when the guest has done
// so is the disk out of the device tree. A guest that stands still, or that hangs in
// the removal of another disk, may never do it: the disk is half out.
//
// Its volume does not wait for the guest. The daemon's close ends or fails every request
// of the device before it answers, and what the VM asks of it later fails. But a VM with a
// disk half out
//   - takes no other one, for its guest lets disks in and out one after another;
//   - would have it in its memory image, and a VM restored from that could never take a
//     disk again. No such image is made, and none is used.
//
// Nothing else writes it down. The device tree says it of a running VM, whichever agent
// asks, and the image's own state.json says it of an image, on whichever host it is.
type volDisks struct {
	named map[string]bool // the config has it: the guest's next reboot opens it again
	there map[string]bool // the device tree has it
}

// volDiskPrefix begins the device id of every volume's disk (vold.DeviceNames).
const volDiskPrefix = "vol-"

// halfOut lists the disks that were taken out and that the guest has not let go.
func (d volDisks) halfOut() (ids []string) {
	for id := range d.there {
		if !d.named[id] {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	return ids
}

// volDevice is a device as both say it: a disk of the config, a node of the device tree.
type volDevice struct {
	ID string `json:"id"`
}

// volDisksAmong picks the volumes' disks out of a VM's devices. A VM has one device at the
// least, and each has its id: anything else is not the whole list.
func volDisksAmong(devices []volDevice) (map[string]bool, error) {
	ids := map[string]bool{}
	for _, d := range devices {
		if strings.HasPrefix(d.ID, volDiskPrefix) {
			ids[d.ID] = true
		}
	}
	if len(devices) == 0 || slices.Contains(devices, volDevice{}) {
		return nil, errors.New("no device in it, or one without an id")
	}
	return ids, nil
}

// volDisksOf asks the hypervisor at apiSock. An answer that is not whole is an error: read
// as "none", it would call a disk gone that is there.
func volDisksOf(apiSock string) (d volDisks, err error) {
	b, err := chAPIRequest(apiSock, 10*time.Second, http.MethodGet, "vm.info")
	if err != nil {
		return d, err
	}
	var vm struct {
		Config struct {
			Disks []volDevice `json:"disks"`
		} `json:"config"`
		Tree map[string]volDevice `json:"device_tree"`
	}
	if err = json.Unmarshal(b, &vm); err == nil {
		d.named, err = volDisksAmong(vm.Config.Disks)
	}
	if err == nil {
		d.there, err = volDisksAmong(slices.Collect(maps.Values(vm.Tree)))
	}
	if err != nil {
		return volDisks{}, fmt.Errorf("cloud-hypervisor vm.info: %w", err)
	}
	return d, nil
}

// volDisksIn reads the same from the memory image in snapDir: its config.json, and its
// state.json, where the device tree is text within the text. An image whose files are whole
// and name no such disk is none of our business, however a hypervisor wrote the rest.
func volDisksIn(snapDir string) (d volDisks, err error) {
	read := func(file string, devices func(b []byte) ([]volDevice, error)) (ids map[string]bool) {
		b, rerr := os.ReadFile(filepath.Join(snapDir, file))
		if rerr == nil && !json.Valid(b) {
			rerr = errors.New("not whole")
		}
		if rerr == nil && bytes.Contains(b, []byte(volDiskPrefix)) {
			var all []volDevice
			if all, rerr = devices(b); rerr == nil {
				ids, rerr = volDisksAmong(all)
			}
		}
		if rerr != nil {
			err = errors.Join(err, fmt.Errorf("%s: %w", file, rerr))
		}
		return ids
	}
	d.named = read("config.json", func(b []byte) ([]volDevice, error) {
		var config struct {
			Disks []volDevice `json:"disks"`
		}
		err := json.Unmarshal(b, &config)
		return config.Disks, err
	})
	d.there = read("state.json", func(b []byte) ([]volDevice, error) {
		var state struct {
			Snapshots map[string]struct {
				Data struct {
					State string `json:"state"`
				} `json:"snapshot_data"`
			} `json:"snapshots"`
		}
		var devices struct {
			Tree map[string]volDevice `json:"device_tree"`
		}
		err := json.Unmarshal(b, &state)
		if err == nil {
			err = json.Unmarshal([]byte(state.Snapshots["device-manager"].Data.State), &devices)
		}
		return slices.Collect(maps.Values(devices.Tree)), err
	})
	if err != nil {
		return volDisks{}, err
	}
	return d, nil
}

// How long an attach or a pull, and a stop, wait for a guest to let go of a disk. A healthy
// one needs some tens of milliseconds.
var (
	volLetGoWait     = 5 * time.Second
	volLetGoStopWait = 2 * time.Second
)

// volAwaitLetGo answers nil once the guest has let go of every disk that was taken out.
func volAwaitLetGo(sandboxID, apiSock string, limit time.Duration) error {
	for end := time.Now().Add(limit); ; time.Sleep(10 * time.Millisecond) {
		d, err := volDisksOf(apiSock)
		if err != nil {
			return fmt.Errorf("the hypervisor does not say which disks the sandbox has: %w", err)
		}
		left := d.halfOut()
		if len(left) == 0 {
			return nil
		}
		if !time.Now().Before(end) {
			log.Printf("[host-agent] %s: its guest has not let go of %s, taken out of its VM", sandboxID, strings.Join(left, ","))
			return errVolNotLetGo
		}
	}
}

// errVolNotLetGo is in the caller's words: the control plane passes the text of a
// volume_busy on to them.
var errVolNotLetGo = &vold.CodedError{Code: "volume_busy", Retryable: true, Msg: "the sandbox has not let go of the disk of a volume that was detached, " +
	"and it takes no other one before it has; retry, or stop and start the sandbox"}

// volTakeDiskOut takes the disk of a mount's opening gen out of the VM, or with gen 0 what
// the mount has of disks there. nil: the hypervisor's config names none any more, or the VM
// has ended. That alone counts, not how the removal was answered: one that failed can have
// been one too many.
func volTakeDiskOut(sandboxID, apiSock, mountID string, gen int) error {
	one, _, _ := vold.DeviceNames(mountID, gen, "")
	var asked error
	for last := false; ; last = true {
		d, err := volDisksOf(apiSock)
		if err != nil {
			if !vmMayRun(sandboxID) {
				return nil
			}
			return fmt.Errorf("the hypervisor does not say whether it still has the disk: %w", errors.Join(asked, err))
		}
		var left []string
		for id := range d.named {
			// One that the guest has thrown out by itself stays in the config: no removal finds it.
			if d.there[id] && (id == one || gen == 0 && strings.HasPrefix(id, volDiskPrefix+mountID+"-g")) {
				left = append(left, id)
			}
		}
		if len(left) == 0 {
			return nil
		}
		slices.Sort(left)
		if last {
			return fmt.Errorf("the hypervisor still has the disk: %w", errors.Join(asked, errors.New(strings.Join(left, ","))))
		}
		for _, id := range left {
			asked = errors.Join(asked, volRemoveDisk(apiSock, id))
		}
	}
}
