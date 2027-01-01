package main

// CREATE admits its blocked gate through a single direct PID 1 connection.
// Subscribe and the JobRemoved listener precede StartTransientUnit; the matching
// completed job AND exact cgroup membership must be confirmed before release.
// Every error kills/reaps the gate before the existing scoped launcher retries.
import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/godbus/dbus/v5"
)

const scopeManager = "org.freedesktop.systemd1.Manager."
const scopeManagerPath = dbus.ObjectPath("/org/freedesktop/systemd1")

type nativeScopeProperty struct {
	Name  string
	Value dbus.Variant
}
type nativeScopeAux struct {
	Name       string
	Properties []nativeScopeProperty
}
type nativeScopeConnection struct {
	conn    *dbus.Conn
	signals chan *dbus.Signal
}
type nativeScopeClient struct {
	token chan struct{}
	bus   *nativeScopeConnection
	// dial opens the PID 1 connection and verify proves a pid is in its scope;
	// nil means /run/systemd/private and /proc. Tests point both at a fake PID 1.
	dial   func(context.Context) (*nativeScopeConnection, error)
	verify func(pid int, unit string) error
}

func newNativeScopeClient() *nativeScopeClient {
	c := &nativeScopeClient{token: make(chan struct{}, 1)}
	c.token <- struct{}{}
	return c
}

var createScopeBus = newNativeScopeClient()

func newCreateScopeBus(ctx context.Context) (*nativeScopeConnection, error) {
	return dialCreateScopeBus(ctx, "/run/systemd/private")
}

func dialCreateScopeBus(ctx context.Context, path string) (*nativeScopeConnection, error) {
	var d net.Dialer
	sock, err := d.DialContext(ctx, "unix", path)
	if err != nil {
		return nil, err
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		sock.Close()
		return nil, fmt.Errorf("scope setup requires deadline")
	}
	if err = sock.SetDeadline(deadline); err != nil {
		sock.Close()
		return nil, err
	}
	// Cancellation bounds authentication too, not just D-Bus method calls. This
	// callback must be stopped before clearing the reusable socket's deadline.
	stop := context.AfterFunc(ctx, func() { sock.Close() })
	c, err := dbus.NewConn(sock)
	if err != nil {
		stop()
		sock.Close()
		return nil, err
	}
	fail := func(err error) (*nativeScopeConnection, error) { stop(); c.Close(); return nil, err }
	if err = c.Auth([]dbus.Auth{dbus.AuthExternal(strconv.Itoa(os.Geteuid()))}); err != nil {
		return fail(err)
	}
	signals := make(chan *dbus.Signal, 128)
	c.Signal(signals)
	// Private PID 1 sockets have no bus daemon (no Hello or AddMatch). Subscribe
	// on THIS connection, which both issues jobs and receives their completion.
	if err = c.Object("org.freedesktop.systemd1", scopeManagerPath).CallWithContext(ctx, scopeManager+"Subscribe", 0).Err; err != nil {
		return fail(err)
	}
	if !stop() || ctx.Err() != nil {
		return fail(ctx.Err())
	}
	if err = sock.SetDeadline(time.Time{}); err != nil {
		return fail(err)
	}
	return &nativeScopeConnection{conn: c, signals: signals}, nil
}
func (c *nativeScopeConnection) Close() { c.conn.Close() }

func nativeCreateScope(ctx context.Context, unit string, pid, cpu, cpuMax, ramMb int) error {
	return createScopeBus.admit(ctx, unit, pid, cpu, cpuMax, ramMb)
}
func (client *nativeScopeClient) admit(ctx context.Context, unit string, pid, cpu, cpuMax, ramMb int) (err error) {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-client.token:
	}
	defer func() { client.token <- struct{}{} }()
	if _, err = client.connectLocked(ctx); err != nil {
		return err
	}
	// A failed/ambiguous RPC, closed signal stream or failed containment proof
	// poisons the connection. Never reuse its queued late job notifications.
	defer func() {
		if err != nil {
			client.bus.Close()
			client.bus = nil
		}
	}()
	props, err := nativeVMScopeProperties(unit, pid, cpu, cpuMax, ramMb)
	if err != nil {
		return err
	}
	// Discard other jobs completed while idle; the queueing RPC below has not
	// happened yet, so none can be the new job. Concurrent requests are serialized.
	client.drainLocked()
	var job dbus.ObjectPath
	err = client.bus.conn.Object("org.freedesktop.systemd1", scopeManagerPath).CallWithContext(ctx, scopeManager+"StartTransientUnit", 0,
		unit, "fail", props, []nativeScopeAux{}).Store(&job)
	if err != nil {
		return err
	}
	if err = awaitNativeScopeJob(ctx, client.bus.signals, job, unit); err != nil {
		return err
	}
	if client.verify != nil {
		return client.verify(pid, unit)
	}
	return verifyNativeScopePID(pid, unit)
}

// connectLocked opens the connection unless a live one is held, and says whether
// it dialed. The caller holds the token.
func (client *nativeScopeClient) connectLocked(ctx context.Context) (bool, error) {
	if client.bus != nil && client.bus.conn.Connected() {
		return false, nil
	}
	if client.bus != nil {
		client.bus.Close()
		client.bus = nil
	}
	dial := client.dial
	if dial == nil {
		dial = newCreateScopeBus
	}
	bus, err := dial(ctx)
	if err != nil {
		return true, err
	}
	client.bus = bus
	return true, nil
}

// drainLocked drops the unit signals PID 1 sent while no admission ran. The
// caller holds the token.
func (client *nativeScopeClient) drainLocked() {
	if client.bus == nil {
		return
	}
	for len(client.bus.signals) > 0 {
		<-client.bus.signals
	}
}

func awaitNativeScopeJob(ctx context.Context, signals <-chan *dbus.Signal, job dbus.ObjectPath, unit string) error {
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case s, ok := <-signals:
			if !ok {
				return fmt.Errorf("scope signal connection closed")
			}
			if s == nil || s.Name != scopeManager+"JobRemoved" || s.Path != scopeManagerPath {
				continue
			}
			var id uint32
			var path dbus.ObjectPath
			var name, result string
			if err := dbus.Store(s.Body, &id, &path, &name, &result); err != nil {
				return fmt.Errorf("scope signal: %w", err)
			}
			if path != job {
				continue
			}
			if name != unit || result != "done" {
				return fmt.Errorf("scope job %s/%s: %s", path, name, result)
			}
			return nil
		}
	}
}

// vmScopeArgsCap is the shared source of limits; unknown properties fail closed.
// cpuMax is a burst VM's threads (cpu_burst.go), cpu for every other VM.
func nativeVMScopeProperties(unit string, pid, cpu, cpuMax, ramMb int) ([]nativeScopeProperty, error) {
	prop := func(name string, v any) nativeScopeProperty { return nativeScopeProperty{name, dbus.MakeVariant(v)} }
	p := []nativeScopeProperty{prop("PIDs", []uint32{uint32(pid)}), prop("CollectMode", "inactive-or-failed")}
	for _, arg := range vmScopeArgsCap(unit, cpu, cpuMax, ramMb) {
		if strings.HasPrefix(arg, "--slice=") {
			p = append(p, prop("Slice", strings.TrimPrefix(arg, "--slice=")))
			continue
		}
		if !strings.HasPrefix(arg, "--property=") {
			continue
		}
		name, value, _ := strings.Cut(strings.TrimPrefix(arg, "--property="), "=")
		if name == "Before" {
			// An ordering dependency, not a limit: the unit names it orders before.
			p = append(p, prop(name, strings.Fields(value)))
			continue
		}
		scale := uint64(1)
		switch name {
		case "CPUWeight", "IOWeight", "TasksMax":
		case "CPUQuota":
			name = "CPUQuotaPerSecUSec"
			if !strings.HasSuffix(value, "%") {
				return nil, fmt.Errorf("invalid CPU quota")
			}
			value, scale = strings.TrimSuffix(value, "%"), 10000
		case "MemoryHigh", "MemoryMax":
			if !strings.HasSuffix(value, "M") {
				return nil, fmt.Errorf("invalid memory cap")
			}
			value, scale = strings.TrimSuffix(value, "M"), 1024*1024
		default:
			return nil, fmt.Errorf("unsupported native scope property %s", name)
		}
		n, err := strconv.ParseUint(value, 10, 64)
		if err != nil || n > ^uint64(0)/scale {
			return nil, fmt.Errorf("invalid scope property %s=%s", name, value)
		}
		p = append(p, prop(name, n*scale))
	}
	return p, nil
}
func verifyNativeScopePID(pid int, unit string) error {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/cgroup", pid))
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, "0::/") && strings.HasSuffix(line, "/"+vmSliceOfUnit(unit)+"/"+unit) {
			return nil
		}
	}
	return fmt.Errorf("pid %d not in confirmed VM scope %s", pid, unit)
}
func startNativeCreateGate(argv []string, r *os.File, chLog *os.File, sandboxID string, cpu, ramMb int,
	admit func(context.Context, string, int, int, int, int) error) (*exec.Cmd, error) {
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = sandboxChildProcessEnv()
	cmd.ExtraFiles = []*os.File{r}
	cmd.Stdout, cmd.Stderr = chLog, chLog
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	unit := fmt.Sprintf("pt-vm-%s-%d.scope", sandboxID, time.Now().UnixNano())
	// A burst VM (cpu_burst.go) is capped at its threads, as scopedCmd does.
	if err := admit(ctx, unit, cmd.Process.Pid, cpu, vmCPUMaxFor(sandboxID, cpu), ramMb); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}
	return cmd, nil
}
