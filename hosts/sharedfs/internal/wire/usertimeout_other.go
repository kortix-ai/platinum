//go:build !linux

package wire

import (
	"net"
	"time"
)

func setUserTimeout(tc *net.TCPConn, d time.Duration) {}
