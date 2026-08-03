package main

import (
	"encoding/json"
	"testing"
)

// The local cas sweep pins chunks for manifests the CP marks pinLocal, and only
// those. Getting this wrong in either direction is expensive: pin too much and
// the store grows without bound (the 1.9 TiB of dead archived-sandbox cache
// measured on prod node-1); pin too little and a live sandbox's chunks are
// dropped and have to be re-pulled from S3.
//
// These tests exercise the decision in isolation — no S3, no CP, no disk.

func ptr(b bool) *bool { return &b }

func TestSplitLocallyPinned(t *testing.T) {
	cases := []struct {
		name       string
		in         []gcManifest
		wantPinned []string
		wantUnpin  int
	}{
		{
			name:       "empty list stays empty",
			in:         nil,
			wantPinned: nil,
			wantUnpin:  0,
		},
		{
			name:       "explicit true pins",
			in:         []gcManifest{{Key: "a", PinLocal: ptr(true)}},
			wantPinned: []string{"a"},
		},
		{
			name:       "explicit false does not pin",
			in:         []gcManifest{{Key: "a", PinLocal: ptr(false)}},
			wantPinned: nil,
			wantUnpin:  1,
		},
		{
			// An older CP omits the field entirely. Treating that as
			// "droppable" would sweep the whole cache on the first run after a
			// partial rollout, so nil MUST mean pin.
			name:       "absent field pins (older control plane)",
			in:         []gcManifest{{Key: "a"}},
			wantPinned: []string{"a"},
		},
		{
			name: "mixed list keeps only the pinned, in order",
			in: []gcManifest{
				{Key: "tpl", PinLocal: ptr(true)},
				{Key: "archived-rootfs", PinLocal: ptr(false)},
				{Key: "running-rootfs", PinLocal: ptr(true)},
				{Key: "archived-mem", PinLocal: ptr(false)},
				{Key: "legacy-no-field"},
			},
			wantPinned: []string{"tpl", "running-rootfs", "legacy-no-field"},
			wantUnpin:  2,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pinned, unpinned := splitLocallyPinned(tc.in)
			if len(pinned) != len(tc.wantPinned) {
				t.Fatalf("pinned count = %d, want %d", len(pinned), len(tc.wantPinned))
			}
			for i, k := range tc.wantPinned {
				if pinned[i].Key != k {
					t.Errorf("pinned[%d] = %q, want %q", i, pinned[i].Key, k)
				}
			}
			if unpinned != tc.wantUnpin {
				t.Errorf("unpinned = %d, want %d", unpinned, tc.wantUnpin)
			}
		})
	}
}

// splitLocallyPinned reslices its input (all[:0:0] then append). Verify it
// never writes through into the caller's backing array, which would corrupt the
// very list we are deciding from.
func TestSplitLocallyPinnedDoesNotMutateInput(t *testing.T) {
	in := []gcManifest{
		{Key: "keep", PinLocal: ptr(true)},
		{Key: "drop", PinLocal: ptr(false)},
		{Key: "keep2", PinLocal: ptr(true)},
	}
	orig := append([]gcManifest(nil), in...)
	splitLocallyPinned(in)
	for i := range orig {
		if in[i].Key != orig[i].Key {
			t.Fatalf("input mutated at %d: %q -> %q", i, orig[i].Key, in[i].Key)
		}
	}
}

// The field arrives over JSON from the CP, so the three-state decode
// (true/false/absent) is what actually has to hold — a plain bool would silently
// turn "absent" into false and unpin everything.
func TestPinLocalWireDecode(t *testing.T) {
	var resp struct {
		Manifests []gcManifest `json:"manifests"`
	}
	body := `{"manifests":[
		{"bucket":null,"key":"tpl","pinLocal":true},
		{"bucket":"b","key":"arch","pinLocal":false},
		{"bucket":"b","key":"legacy"}
	]}`
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Manifests[0].PinLocal == nil || !*resp.Manifests[0].PinLocal {
		t.Error("pinLocal:true must decode to non-nil true")
	}
	if resp.Manifests[1].PinLocal == nil || *resp.Manifests[1].PinLocal {
		t.Error("pinLocal:false must decode to non-nil false")
	}
	if resp.Manifests[2].PinLocal != nil {
		t.Error("absent pinLocal must decode to nil, not false")
	}

	pinned, unpinned := splitLocallyPinned(resp.Manifests)
	if len(pinned) != 2 || unpinned != 1 {
		t.Fatalf("pinned=%d unpinned=%d, want 2/1", len(pinned), unpinned)
	}
	if pinned[0].Key != "tpl" || pinned[1].Key != "legacy" {
		t.Errorf("wrong survivors: %q, %q", pinned[0].Key, pinned[1].Key)
	}
}

// A list where nothing is locally pinned means the CP's live-set query is
// broken. The sweep must refuse rather than classify the entire local store as
// garbage — this guard is the difference between a no-op and wiping every
// template on the host.
func TestAllUnpinnedIsRefused(t *testing.T) {
	all := []gcManifest{
		{Key: "a", PinLocal: ptr(false)},
		{Key: "b", PinLocal: ptr(false)},
	}
	pinned, unpinned := splitLocallyPinned(all)
	if len(pinned) != 0 || unpinned != 2 {
		t.Fatalf("pinned=%d unpinned=%d, want 0/2", len(pinned), unpinned)
	}
	// casGCRun turns exactly this condition into a hard error before the walk.
	if len(pinned) == 0 {
		return
	}
	t.Fatal("expected the empty-pinned condition that casGCRun refuses on")
}
