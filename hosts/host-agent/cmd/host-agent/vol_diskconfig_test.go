package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

type tokenBucket struct {
	Size       uint64 `json:"size"`
	RefillTime uint64 `json:"refill_time"`
}

// The add-disk JSON a hot attach sends describes the same disk as the --disk
// spec a cold boot gives it: every key, value for value.
func TestVolDiskConfigMatchesTheBootSpec(t *testing.T) {
	for _, ro := range []bool{false, true} {
		for _, lim := range []vmRateLimits{{}, {DiskMBps: 200}, {DiskIOPS: 3000}, {DiskMBps: 50, DiskIOPS: 800}} {
			d := vold.Device{NodePath: "/var/x/vol/vm_1", CHID: "vol1", Serial: "pv1", ReadOnly: ro}
			spec := volDiskSpec(d, 3) + lim.diskOpts()
			want := map[string]string{}
			for _, kv := range strings.Split(spec, ",") {
				k, v, _ := strings.Cut(kv, "=")
				want[k] = v
			}
			raw, err := json.Marshal(volDiskConfig(d, 3, lim))
			if err != nil {
				t.Fatal(err)
			}
			var c struct {
				Path      string `json:"path"`
				Readonly  bool   `json:"readonly"`
				ImageType string `json:"image_type"`
				Direct    bool   `json:"direct"`
				NumQueues int    `json:"num_queues"`
				QueueSize int    `json:"queue_size"`
				ID        string `json:"id"`
				Serial    string `json:"serial"`
				RL        *struct {
					Bandwidth *tokenBucket `json:"bandwidth"`
					Ops       *tokenBucket `json:"ops"`
				} `json:"rate_limiter_config"`
			}
			if err := json.Unmarshal(raw, &c); err != nil {
				t.Fatal(err)
			}
			onoff := map[bool]string{true: "on", false: "off"}
			got := map[string]string{
				"path": c.Path, "readonly": onoff[c.Readonly], "image_type": strings.ToLower(c.ImageType), "direct": onoff[c.Direct],
				"num_queues": fmt.Sprint(c.NumQueues), "queue_size": fmt.Sprint(c.QueueSize), "id": c.ID, "serial": c.Serial,
			}
			if c.RL != nil && c.RL.Bandwidth != nil {
				got["bw_size"], got["bw_refill_time"] = fmt.Sprint(c.RL.Bandwidth.Size), fmt.Sprint(c.RL.Bandwidth.RefillTime)
			}
			if c.RL != nil && c.RL.Ops != nil {
				got["ops_size"], got["ops_refill_time"] = fmt.Sprint(c.RL.Ops.Size), fmt.Sprint(c.RL.Ops.RefillTime)
			}
			if fmt.Sprint(got) != fmt.Sprint(want) {
				t.Errorf("ro=%v limits=%+v:\n json %v\n spec %v", ro, lim, got, want)
			}
		}
	}
}
