//go:build linux

package main

import (
	"errors"
	"os"
	"strings"
)

// Local attachment JSON may have been lost by an old agent. Inspect kernel
// bind roots as an independent absence proof; do not infer it from records.
func juicefsQuotaHandoffMountAbsence(org, volume string) error {
	b, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return errors.New("JuiceFS handoff mount inventory unavailable")
	}
	root := "/orgs/" + org + "/volumes/" + volume
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 {
			return errors.New("JuiceFS handoff mount inventory malformed")
		}
		if fields[3] == root || strings.HasPrefix(fields[3], root+"/") {
			return errors.New("JuiceFS handoff retains a kernel bind export")
		}
	}
	return nil
}
