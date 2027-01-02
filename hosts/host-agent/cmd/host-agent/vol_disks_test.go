package main

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// diskCH is a stand-in for the hypervisor of a VM, behind its API socket, as far as disks
// go: which ones the VM has, and what becomes of one that goes in or comes out.
type diskCH struct {
	sock string

	mu      sync.Mutex
	named   []string // in its config
	there   []string // in its device tree
	refuses bool     // it takes no disk in and none out
	lies    bool     // it answers a removal that it has taken with an error, and one that it has not taken with yes
	hangs   bool     // its guest lets go of no disk
	info    func(w http.ResponseWriter)
	note    func(call string) // told of every disk that goes in or comes out
}

// newDiskCH has it listen at sock, or anywhere, for a VM that boots from _disk0 and has
// the disks vols.
func newDiskCH(t *testing.T, sock string, vols ...string) *diskCH {
	t.Helper()
	if sock == "" {
		dir, err := os.MkdirTemp("/tmp", "ptc") // a test's own folder can be too long a path for a socket
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		sock = filepath.Join(dir, "api.sock")
	}
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	disks := append([]string{"_disk0"}, vols...)
	d := &diskCH{sock: sock, named: disks, there: slices.Clone(disks), note: func(string) {}}
	srv := &http.Server{Handler: http.HandlerFunc(d.serve)}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return d
}

func (d *diskCH) serve(w http.ResponseWriter, r *http.Request) {
	var disk volDevice
	_ = json.NewDecoder(r.Body).Decode(&disk)
	d.mu.Lock()
	defer d.mu.Unlock()
	other := func(id string) bool { return id == disk.ID }
	switch op := strings.TrimPrefix(r.URL.Path, "/api/v1/"); op {
	case "vm.info":
		if d.info != nil {
			d.info(w)
			return
		}
		d.says(w)
	case "vm.add-disk":
		d.note("add " + disk.ID)
		if d.refuses || slices.Contains(d.there, disk.ID) {
			http.Error(w, `["Identifier is not unique"]`, http.StatusInternalServerError)
			return
		}
		d.named, d.there = append(d.named, disk.ID), append(d.there, disk.ID)
		_, _ = w.Write([]byte(`{}`))
	case "vm.remove-device":
		d.note("remove " + disk.ID)
		takes := !d.refuses && slices.Contains(d.there, disk.ID)
		if takes {
			d.named = slices.DeleteFunc(d.named, other)
		}
		if takes && !d.hangs {
			d.there = slices.DeleteFunc(d.there, other)
		}
		if takes == d.lies {
			http.Error(w, `["Failed to find device corresponding to the given identifier"]`, http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

func (d *diskCH) says(w http.ResponseWriter) {
	config, tree := chDisks(d.named, d.there)
	_, _ = w.Write([]byte(`{"config":` + config + `,"state":"Running","device_tree":` + tree + `}`))
}

func (d *diskCH) set(change func()) {
	d.mu.Lock()
	defer d.mu.Unlock()
	change()
}

// letsGo: its guest has let go of what was taken out.
func (d *diskCH) letsGo() {
	d.set(func() { d.hangs, d.there = false, slices.Clone(d.named) })
}

// chDisks is how a hypervisor writes them down: its config, and its device tree, where
// each disk has the PCI device that carries it beside it.
func chDisks(named, there []string) (config, tree string) {
	disks, nodes := []volDevice{}, map[string]volDevice{}
	for _, id := range named {
		disks = append(disks, volDevice{ID: id})
	}
	for _, id := range there {
		nodes[id], nodes["_virtio-pci-"+id] = volDevice{ID: id}, volDevice{ID: "_virtio-pci-" + id}
	}
	c, _ := json.Marshal(map[string]any{"disks": disks})
	n, _ := json.Marshal(nodes)
	return string(c), string(n)
}

// writeImage writes what a memory image in dir says of its VM's disks.
func writeImage(t *testing.T, dir string, named, there []string) {
	t.Helper()
	config, tree := chDisks(named, there)
	writeRestoreTestFile(t, filepath.Join(dir, "config.json"), config)
	state, err := json.Marshal(map[string]any{"snapshots": map[string]any{
		"cpu-manager":    map[string]any{"snapshot_data": map[string]any{"state": `{"vcpus":1}`}},
		"device-manager": map[string]any{"snapshot_data": map[string]any{"state": `{"device_tree":` + tree + `,"device_id_cnt":3}`}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	writeRestoreTestFile(t, filepath.Join(dir, "state.json"), string(state))
}

// What a hypervisor does not say in full is not "it has no such disk": whoever goes by it
// would give the volume of a running VM away.
func TestAnAnswerThatIsNotWholeSaysNothingOfTheDisks(t *testing.T) {
	d := newDiskCH(t, "", "vol-vm_a-g1")
	if got, err := volDisksOf(d.sock); err != nil || !got.named["vol-vm_a-g1"] || !got.there["vol-vm_a-g1"] || len(got.named)+len(got.there) != 2 {
		t.Fatalf("a whole answer reads %+v (%v)", got, err)
	}
	config, tree := chDisks([]string{"_disk0"}, []string{"_disk0"})
	whole := `{"config":` + config + `,"state":"Running","device_tree":` + tree + `}`
	say := func(s string) func(http.ResponseWriter) {
		return func(w http.ResponseWriter) { _, _ = w.Write([]byte(s)) }
	}
	for name, info := range map[string]func(http.ResponseWriter){
		"none":                     say(""),
		"null":                     say("null"),
		"an empty one":             say("{}"),
		"half of one":              say(whole[:len(whole)/2]),
		"without its device tree":  say(`{"config":` + config + `}`),
		"without its config":       say(`{"device_tree":` + tree + `}`),
		"without any disk":         say(`{"config":{"disks":[]},"device_tree":` + tree + `}`),
		"a disk without a name":    say(`{"config":{"disks":[{"id":"_disk0"},{"path":"/x"}]},"device_tree":` + tree + `}`),
		"another form of the tree": say(`{"config":` + config + `,"device_tree":[]}`),
		"a failure":                func(w http.ResponseWriter) { http.Error(w, whole, http.StatusInternalServerError) },
		"one that breaks off": func(w http.ResponseWriter) {
			w.Header().Set("Content-Length", "100000")
			_, _ = w.Write([]byte(whole))
		},
		"one without an end": func(w http.ResponseWriter) {
			_, _ = w.Write([]byte(whole + strings.Repeat(" ", chAPIAnswerMax)))
		},
	} {
		d.set(func() { d.info = info })
		if got, err := volDisksOf(d.sock); err == nil {
			t.Errorf("%s: read as %+v", name, got)
		}
	}
	d.set(func() { d.info = nil })
	_ = os.Remove(d.sock)
	if got, err := volDisksOf(d.sock); err == nil {
		t.Errorf("nobody there: read as %+v", got)
	}
}

// A memory image says itself which disks its VM had: also the one that a detach took out
// and that the guest had not let go. What it does not say in full counts as if it had one.
func TestAMemoryImageSaysWhichDisksItsGuestHas(t *testing.T) {
	const gone, stays = "vol-vm_gone-g2", "vol-vm_stays-g1"
	all := []string{"_disk0", stays, gone}
	dir := t.TempDir()
	config, state := filepath.Join(dir, "config.json"), filepath.Join(dir, "state.json")
	writeImage(t, dir, all, all)
	if got, err := volDisksIn(dir); err != nil || len(got.halfOut()) > 0 || !got.named[gone] || !got.named[stays] {
		t.Fatalf("a whole image reads %+v (%v)", got, err)
	}
	writeImage(t, dir, all[:2], all)
	if got, err := volDisksIn(dir); err != nil || !slices.Equal(got.halfOut(), []string{gone}) || got.named[gone] {
		t.Fatalf("an image with a disk half out reads %+v (%v)", got, err)
	}
	writeRestoreTestFile(t, config, `{"disks":[{"path":"/written/otherwise"}]}`)
	writeRestoreTestFile(t, state, `{"written":"otherwise"}`)
	if got, err := volDisksIn(dir); err != nil || len(got.named)+len(got.there) > 0 {
		t.Fatalf("an image without a volume, of a hypervisor that writes otherwise, reads %+v (%v)", got, err)
	}
	for name, spoil := range map[string]func(){
		"no config":                          func() { _ = os.Remove(config) },
		"half a config":                      func() { _ = os.Truncate(config, 20) },
		"a config without disks":             func() { writeRestoreTestFile(t, config, `{}`) },
		"a config with a disk without an id": func() { writeRestoreTestFile(t, config, `{"disks":[{"id":"`+stays+`"},{"id":"`+gone+`"},{}]}`) },
		"no state":                           func() { _ = os.Remove(state) },
		"half a state":                       func() { _ = os.Truncate(state, 200) },
		"a state that is empty":              func() { _ = os.Truncate(state, 0) },
		"a state that names it elsewhere":    func() { writeRestoreTestFile(t, state, `{"snapshots":{"devices":"`+gone+`"}}`) },
	} {
		writeImage(t, dir, all, all)
		spoil()
		if got, err := volDisksIn(dir); err == nil && len(got.halfOut()) == 0 {
			t.Errorf("%s: read as %+v", name, got)
		}
	}
}

// quickLetGo shortens the wait for a guest that does not let go of a disk.
func quickLetGo(t *testing.T) {
	t.Helper()
	attach, stop := volLetGoWait, volLetGoStopWait
	volLetGoWait, volLetGoStopWait = 50*time.Millisecond, 50*time.Millisecond
	t.Cleanup(func() { volLetGoWait, volLetGoStopWait = attach, stop })
}
