package ublk

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// DeviceCap is the device cap a volume host runs with: one device per volume
// mount on the host. The driver's default (64) is reached by a host of a dozen
// sandboxes with a handful of volumes each, and past it ADD_DEV fails with
// EACCES, so every new mount on the host fails. Device memory is lazy (the
// per-tag buffers are touched only by IO), so the cap is not what bounds it.
const DeviceCap = 1024

// NearLimitPct is the share of the cap at which a host pages, before mounts
// start failing.
const NearLimitPct = 80

// Test seams: the driver's cap and the directory holding one entry per device.
var (
	limitPath = "/sys/module/ublk_drv/parameters/ublks_max"
	charDir   = "/sys/class/ublk-char"
)

// Limit reads the driver's device cap.
func Limit() (int, error) {
	b, err := os.ReadFile(limitPath)
	if err != nil {
		return 0, err
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		return 0, fmt.Errorf("ublks_max %q: %w", b, err)
	}
	return n, nil
}

// EnsureLimit raises the driver's cap to at least n (it is writable while
// the module is loaded and counts only new devices) and returns the cap in
// force. A cap already above n is left alone.
func EnsureLimit(n int) (int, error) {
	cur, err := Limit()
	if err != nil || cur >= n {
		return cur, err
	}
	if err := os.WriteFile(limitPath, []byte(strconv.Itoa(n)), 0o644); err != nil {
		return cur, fmt.Errorf("raise ublks_max %d -> %d: %w", cur, n, err)
	}
	return Limit()
}

// Count is how many devices exist on the host, whoever made them: the
// driver counts every one against its cap.
func Count() (int, error) {
	es, err := os.ReadDir(charDir)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, e := range es {
		if strings.HasPrefix(e.Name(), "ublkc") {
			n++
		}
	}
	return n, nil
}

// List returns the ids of every device on the host, whoever made them
// (one ublkc<id> entry each), in no particular order.
func List() ([]int, error) {
	es, err := os.ReadDir(charDir)
	if err != nil {
		return nil, err
	}
	var ids []int
	for _, e := range es {
		rest, ok := strings.CutPrefix(e.Name(), "ublkc")
		if !ok {
			continue
		}
		if id, err := strconv.Atoi(rest); err == nil && id >= 0 {
			ids = append(ids, id)
		}
	}
	return ids, nil
}

// NearLimit reports the device count and cap when the host has used
// NearLimitPct of its devices.
func NearLimit() (count, limit int, near bool) {
	limit, err := Limit()
	if err != nil || limit <= 0 {
		return 0, 0, false
	}
	count, err = Count()
	if err != nil {
		return 0, limit, false
	}
	return count, limit, count*100 >= limit*NearLimitPct
}
