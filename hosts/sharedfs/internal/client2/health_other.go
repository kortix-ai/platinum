//go:build !linux

package client2

import (
	"net"
	"time"
)

// lastDataRecv: the kernel's receive time is Linux's (health_linux.go).
func lastDataRecv(net.Conn) (time.Time, bool) { return time.Time{}, false }
