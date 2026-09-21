//go:build !linux

package main

import "net/http"

// The gateway's confinement is openat2; there is no equivalent elsewhere, so
// a non-Linux build never advertises it and refuses every request.
const juicefsFileGatewaySupported = false

func juicefsFileGatewayServe(w http.ResponseWriter, _ *http.Request, _ juicefsConfig, _, _, _ string) {
	writeGatewayError(w, gatewayErr(http.StatusNotImplemented, "unsupported", "the JuiceFS file gateway requires Linux"))
}
