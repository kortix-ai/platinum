package client

import "syscall"

// Pulled out so client.go does not import syscall directly for two constants.
var (
	syscallECONNREFUSED error = syscall.ECONNREFUSED
	syscallECONNRESET   error = syscall.ECONNRESET
)
