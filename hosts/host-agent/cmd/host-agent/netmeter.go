package main

// Per-sandbox network egress metering.
//
// WHAT IS COUNTED: bytes a guest sends to the internet. Two places see them:
//
//   - the FORWARD hook, for everything the host routes out for the guest
//     (iifname pt-br0, oifname anything else, destination not private);
//   - the INPUT hook on the egress proxy's port, for sandboxes whose policy
//     redirects :80/:443 into the host proxy. The proxy's own upstream sockets
//     are host OUTPUT and never cross forward, so without this a domain-policy
//     sandbox would send for free. The prerouting redirect has already
//     rewritten the destination by input, so the match is `tcp dport 18050`.
//
// Not counted: preview/edge traffic (ingress), sandbox<->sandbox (oifname is
// the bridge), and anything the host itself originates for a sandbox (volumes,
// S3, CAS).
//
// WHERE: a table of our own, inet pt_meter, never a chain in platinum_filter or
// platinum_nat. 03-network.sh deletes platinum_nat wholesale, and the filter
// table belongs to policy; a meter that shares either inherits their churn. The
// chains sit at priority 50, after every filter chain (guard -10, xtenant -20,
// policy 0), so a packet a policy dropped is never billed.
//
// IDENTITY: br_netfilter is off, so at the IP hooks iifname is pt-br0, never the
// TAP. The bridge's anti-spoof sets (l2iso) make `ip saddr` trustworthy, so the
// counter is chosen by source address through a map: @m4/@m6 map a guest
// address to a NAMED counter object. An address and a TAP name are both
// recycled across lifecycles, so neither is an identity. The counter's NAME is:
// eg_<sandboxId>_<epoch>, where the epoch is fresh random per binding. A counter
// is never reset; it is reported cumulatively under its (sandboxId, epoch) and
// the control plane takes deltas. A new lifecycle gets a new epoch, so a
// recycled address can never carry one sandbox's bytes into another's total.
//
// LIFECYCLE: bound right after the TAP is created (before cloud-hypervisor is
// launched, so before the guest's first packet), released in teardownTAP, the
// single teardown choke point. Release reads the counter one last time, writes
// a FINAL record to a durable spool, and only then deletes it. The reporter
// sends the spool until the control plane acks each record.
//
// Every nft failure here is logged and swallowed. A meter must never fail a
// create or a teardown.

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

const (
	meterTable    = "pt_meter"
	meterFwdChain = "ptm_fwd" // `fwd`, `meter`, `egress` are all nft keywords
	meterInChain  = "ptm_in"
	meterPrio     = 50 // after every filter chain; nft prints it as "security"

	// Bumped whenever a rule below changes, so the self-heal replaces the old
	// generation instead of accepting it.
	meterRuleFwd4 = "ptm-fwd4-v1"
	meterRuleFwd6 = "ptm-fwd6-v1"
	meterRuleIn4  = "ptm-inp4-v1"

	meterReportEvery = 30 * time.Second
	// An unchanged live counter is still resent this often. The control plane
	// prunes a cursor nobody has touched for 30 days, and a pruned cursor of a
	// live epoch would bill that epoch's whole counter again on its next report:
	// a sandbox that sent nothing for a month must keep its cursor alive.
	meterRefreshEvery = 24 * time.Hour
	meterBatchMax     = 2000
	// A final record the control plane has not acked in this long is dropped.
	// The CP has been unreachable or refusing the route for a week; holding
	// more would only grow the file.
	meterSpoolMaxAge  = 7 * 24 * time.Hour
	meterSpoolMaxRecs = 200000
)

// Destinations that are not the internet. Sandbox<->sandbox is already out via
// oifname; these cover the host's private links (tailnet, private network,
// link-local metadata) and multicast.
var (
	meterInternal4 = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
		"169.254.0.0/16", "127.0.0.0/8", "224.0.0.0/4"}
	meterInternal6 = []string{"fc00::/7", "fe80::/10", "::1/128", "ff00::/8"}
)

// meterRules is every rule the table must hold, keyed by chain, each tagged
// with the comment the self-heal compares against.
func meterRules() map[string][][2]string {
	return map[string][][2]string{
		meterFwdChain: {
			{meterRuleFwd4, fmt.Sprintf(`iifname "%s" oifname != "%s" ip daddr != @int4 counter name ip saddr map @m4`, bridgeName, bridgeName)},
			{meterRuleFwd6, fmt.Sprintf(`iifname "%s" oifname != "%s" ip6 daddr != @int6 counter name ip6 saddr map @m6`, bridgeName, bridgeName)},
		},
		meterInChain: {
			{meterRuleIn4, fmt.Sprintf(`iifname "%s" tcp dport %d counter name ip saddr map @m4`, bridgeName, proxyPort)},
		},
	}
}

// ─────────────────────────── counter names ───────────────────────────

// Sandbox ids are sbx_<alnum>. Anything else is hex-encoded under a second
// prefix rather than refused, so an unexpected id is still metered.
var meterRawID = regexp.MustCompile(`^[A-Za-z0-9_]{1,200}$`)
var meterEpochRe = regexp.MustCompile(`^[0-9a-f]{8}$`)

func newMeterEpoch() string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%08x", uint32(time.Now().UnixNano()))
	}
	return hex.EncodeToString(b[:])
}

// meterCounterName encodes (sandboxId, epoch) into an nft object name: only
// [A-Za-z0-9_], well under NFT_OBJ_MAXNAMELEN (256).
func meterCounterName(sandboxID, epoch string) (string, bool) {
	if !meterEpochRe.MatchString(epoch) || sandboxID == "" {
		return "", false
	}
	if meterRawID.MatchString(sandboxID) {
		return "eg_" + sandboxID + "_" + epoch, true
	}
	if len(sandboxID) > 100 {
		return "", false
	}
	return "egx_" + hex.EncodeToString([]byte(sandboxID)) + "_" + epoch, true
}

// parseMeterCounterName is meterCounterName's inverse. ok=false for any name
// this agent did not mint.
func parseMeterCounterName(name string) (sandboxID, epoch string, ok bool) {
	i := strings.LastIndexByte(name, '_')
	if i < 0 {
		return "", "", false
	}
	epoch = name[i+1:]
	if !meterEpochRe.MatchString(epoch) {
		return "", "", false
	}
	head := name[:i]
	switch {
	case strings.HasPrefix(head, "eg_"):
		sandboxID = head[len("eg_"):]
		if !meterRawID.MatchString(sandboxID) {
			return "", "", false
		}
	case strings.HasPrefix(head, "egx_"):
		b, err := hex.DecodeString(head[len("egx_"):])
		if err != nil || len(b) == 0 {
			return "", "", false
		}
		sandboxID = string(b)
	default:
		return "", "", false
	}
	return sandboxID, epoch, true
}

// ─────────────────────────── kernel state ───────────────────────────

// meterState is one `nft -j list table inet pt_meter`.
type meterState struct {
	counters map[string]uint64 // counter name -> bytes
	m4, m6   map[string]string // guest address -> counter name
	chains   map[string]meterChainSpec
	rules    map[string][]string // chain -> rule comments, in order
	sets     map[string]bool     // set/map names present
	// The flow sampler's sets (netflows.go): the connections recorded, and the
	// guest addresses it no longer records.
	flows []meterFlow
	quiet map[string]bool
}

type meterChainSpec struct {
	typ, hook string
	prio      int
	base      bool
}

// parseMeterState decodes nft's JSON listing of the meter table.
func parseMeterState(out []byte) (*meterState, error) {
	var doc struct {
		Nftables []map[string]json.RawMessage `json:"nftables"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		return nil, err
	}
	st := &meterState{
		counters: map[string]uint64{},
		m4:       map[string]string{},
		m6:       map[string]string{},
		chains:   map[string]meterChainSpec{},
		rules:    map[string][]string{},
		sets:     map[string]bool{},
		quiet:    map[string]bool{},
	}
	for _, obj := range doc.Nftables {
		if raw, ok := obj["counter"]; ok {
			var c struct {
				Name  string `json:"name"`
				Table string `json:"table"`
				Bytes uint64 `json:"bytes"`
			}
			if json.Unmarshal(raw, &c) == nil && c.Name != "" && (c.Table == "" || c.Table == meterTable) {
				st.counters[c.Name] = c.Bytes
			}
		}
		if raw, ok := obj["chain"]; ok {
			var c struct {
				Name string `json:"name"`
				Type string `json:"type"`
				Hook string `json:"hook"`
				Prio *int   `json:"prio"`
			}
			if json.Unmarshal(raw, &c) == nil && c.Name != "" {
				spec := meterChainSpec{typ: c.Type, hook: c.Hook}
				if c.Prio != nil {
					spec.prio, spec.base = *c.Prio, true
				}
				st.chains[c.Name] = spec
			}
		}
		if raw, ok := obj["rule"]; ok {
			var r struct {
				Chain   string `json:"chain"`
				Comment string `json:"comment"`
			}
			if json.Unmarshal(raw, &r) == nil {
				st.rules[r.Chain] = append(st.rules[r.Chain], r.Comment)
			}
		}
		if raw, ok := obj["set"]; ok {
			var s struct {
				Name string `json:"name"`
			}
			if json.Unmarshal(raw, &s) == nil && s.Name != "" {
				st.sets[s.Name] = true
				parseFlowSet(s.Name, raw, st)
			}
		}
		if raw, ok := obj["map"]; ok {
			var m struct {
				Name string            `json:"name"`
				Map  string            `json:"map"`
				Elem []json.RawMessage `json:"elem"`
			}
			if json.Unmarshal(raw, &m) != nil || m.Name == "" {
				continue
			}
			st.sets[m.Name] = m.Map == "counter"
			dst := st.m4
			if m.Name == "m6" {
				dst = st.m6
			} else if m.Name != "m4" {
				continue
			}
			for _, e := range m.Elem {
				// [ "10.42.1.2", "eg_sbx_x_0011aabb" ]
				var pair []json.RawMessage
				if json.Unmarshal(e, &pair) != nil || len(pair) != 2 {
					continue
				}
				var k, v string
				if json.Unmarshal(pair[0], &k) != nil || json.Unmarshal(pair[1], &v) != nil {
					continue
				}
				dst[k] = v
			}
		}
	}
	return st, nil
}

// meterNft is swapped in tests. stdin, when non-empty, is fed to `nft -f -`.
var meterNft = func(stdin string, args ...string) ([]byte, error) {
	cmd := exec.Command("nft", args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	return cmd.CombinedOutput()
}

var errMeterNoTable = errors.New("meter table absent")

func listMeterState() (*meterState, error) {
	out, err := meterNft("", "-j", "list", "table", "inet", meterTable)
	if err != nil {
		if bytes.Contains(out, []byte("No such file")) {
			return nil, errMeterNoTable
		}
		return nil, fmt.Errorf("list %s: %w: %s", meterTable, err, bytes.TrimSpace(out))
	}
	return parseMeterState(out)
}

// readMeterCounter reads one counter's bytes fresh.
func readMeterCounter(name string) (uint64, bool) {
	out, err := meterNft("", "-j", "list", "counter", "inet", meterTable, name)
	if err != nil {
		return 0, false
	}
	st, err := parseMeterState(out)
	if err != nil {
		return 0, false
	}
	b, ok := st.counters[name]
	return b, ok
}

// ─────────────────────────── self-heal ───────────────────────────

// meterHealScript returns the nft -f script that brings st to the wanted
// shape, or "" when nothing is missing. LIST-COMPARE-REPAIR like the egress
// guard: the table is never deleted, because the counters in it are bytes
// nobody has billed yet.
func meterHealScript(st *meterState) string {
	var b strings.Builder
	t := "inet " + meterTable
	if st == nil {
		fmt.Fprintf(&b, "add table %s\n", t)
		st = &meterState{chains: map[string]meterChainSpec{}, rules: map[string][]string{}, sets: map[string]bool{}}
	}
	if !st.sets["int4"] {
		fmt.Fprintf(&b, "add set %s int4 { type ipv4_addr; flags interval; elements = { %s } }\n", t, strings.Join(meterInternal4, ", "))
	}
	if !st.sets["int6"] {
		fmt.Fprintf(&b, "add set %s int6 { type ipv6_addr; flags interval; elements = { %s } }\n", t, strings.Join(meterInternal6, ", "))
	}
	if v, ok := st.sets["m4"]; !ok || !v {
		if ok {
			fmt.Fprintf(&b, "delete map %s m4\n", t)
		}
		fmt.Fprintf(&b, "add map %s m4 { type ipv4_addr : counter; }\n", t)
	}
	if v, ok := st.sets["m6"]; !ok || !v {
		if ok {
			fmt.Fprintf(&b, "delete map %s m6\n", t)
		}
		fmt.Fprintf(&b, "add map %s m6 { type ipv6_addr : counter; }\n", t)
	}
	hooks := map[string]string{meterFwdChain: "forward", meterInChain: "input"}
	rules := meterRules()
	for _, chain := range []string{meterFwdChain, meterInChain} {
		spec, exists := st.chains[chain]
		specOK := exists && spec.base && spec.typ == "filter" && spec.hook == hooks[chain] && spec.prio == meterPrio
		var want []string
		for _, r := range rules[chain] {
			want = append(want, r[0])
		}
		rulesOK := specOK && equalStrings(st.rules[chain], want)
		if rulesOK {
			continue
		}
		if exists {
			fmt.Fprintf(&b, "flush chain %s %s\n", t, chain)
		}
		if exists && !specOK {
			fmt.Fprintf(&b, "delete chain %s %s\n", t, chain)
		}
		if !specOK {
			fmt.Fprintf(&b, "add chain %s %s { type filter hook %s priority %d; policy accept; }\n", t, chain, hooks[chain], meterPrio)
		}
		for _, r := range rules[chain] {
			fmt.Fprintf(&b, "add rule %s %s %s comment \"%s\"\n", t, chain, r[1], r[0])
		}
	}
	return b.String()
}

// ensureMeterTable installs or repairs the table, returning the state after.
func ensureMeterTable() (*meterState, error) {
	st, err := listMeterState()
	if err != nil && !errors.Is(err, errMeterNoTable) {
		return nil, err
	}
	if script := meterHealScript(st); script != "" {
		if out, err := meterNft(script, "-f", "-"); err != nil {
			return nil, fmt.Errorf("install %s: %w: %s", meterTable, err, bytes.TrimSpace(out))
		}
		log.Printf("[netmeter] table inet %s installed/repaired", meterTable)
		if st, err = listMeterState(); err != nil {
			return nil, err
		}
	}
	// The flow sampler's half, in a transaction of its own: a kernel or nft
	// that refuses it must never cost the byte meter its repair.
	if script := flowHealScript(st); script != "" {
		if out, err := meterNft(script, "-f", "-"); err != nil {
			log.Printf("[netflows] WARN install: %v: %s", err, bytes.TrimSpace(out))
			return st, nil
		}
		log.Printf("[netflows] sampler installed/repaired in inet %s", meterTable)
		return listMeterState()
	}
	return st, nil
}

// ─────────────────────────── bindings ───────────────────────────

type meterBinding struct {
	sandboxID, epoch, counter string
	ip4, ip6                  string
	// boundAt is when this agent made the binding (zero when it adopted one a
	// previous process made). quiet: the control plane said this sandbox is
	// not a runner VM, so its addresses are in the flow sampler's skip sets
	// (netflows.go).
	boundAt time.Time
	quiet   bool
}

var meter = struct {
	// A sync.Mutex whose starts can go ahead of queued teardowns
	// (netlocks_create_first.go).
	createFirstMutex
	byTap map[string]*meterBinding
	// owner is OUR belief of which counter each address maps to. Release
	// deletes an element only while it still points at the releasing counter:
	// a later binding that took the address over must keep it.
	owner map[string]string
}{byTap: map[string]*meterBinding{}, owner: map[string]string{}}

// meterBindTap gives a fresh TAP a new counter and points the guest's
// addresses at it. Called after setupTAP / before attachTAPBridge, and always
// before cloud-hypervisor starts. A prior binding on the same TAP name is
// finalized first: the name has been recycled.
func meterBindTap(sandboxID, tapName, ip string) {
	if tapName == "" || ip == "" {
		return
	}
	if meterBindGroupCommit.Load() {
		meterBindTapGrouped(sandboxID, tapName, ip) // netmeter_group.go: the same critical section, shared by a round
		return
	}
	meter.LockStart()
	defer meter.Unlock()
	meterBindLocked(sandboxID, tapName, ip, true)
}

// meterBindLocked does the work. steal=true replaces an element that maps the
// address to a different counter: the create path knows the address is now
// this guest's (a missed teardown left the old one). The reconcile pass binds
// with steal=false and backs off on any conflict.
func meterBindLocked(sandboxID, tapName, ip string, steal bool) {
	b := meterPrepareLocked(sandboxID, tapName, ip)
	if b == nil {
		return
	}
	meterCommitLocked(tapName, b, steal)
}

// meterPrepareLocked finalizes a prior binding on the TAP name (it has been
// recycled) and makes the new one: a fresh epoch and counter name, nothing
// created yet. nil: a build VM, or an id that does not encode to a counter name
// (logged).
func meterPrepareLocked(sandboxID, tapName, ip string) *meterBinding {
	if old := meter.byTap[tapName]; old != nil {
		delete(meter.byTap, tapName)
		meterFinalizeLocked(old, "tap rebound")
	}
	if isBuildVM(sandboxID) { // build_vm.go: no sandbox's traffic, as a build on the host's is not
		return nil
	}
	epoch := newMeterEpoch()
	name, ok := meterCounterName(sandboxID, epoch)
	if !ok {
		log.Printf("[netmeter] WARN %s: id does not encode to a counter name; egress not metered", sandboxID)
		return nil
	}
	b := &meterBinding{sandboxID: sandboxID, epoch: epoch, counter: name, ip4: ip, boundAt: time.Now()}
	if v6, ok := l2iso.GuestIP6(ip); ok {
		b.ip6 = v6
	}
	return b
}

// meterBindScript is the nft script of b's counter and elements.
func meterBindScript(b *meterBinding) string {
	t := "inet " + meterTable
	script := fmt.Sprintf("add counter %s %s\nadd element %s m4 { %s : \"%s\" }\n", t, b.counter, t, b.ip4, b.counter)
	if b.ip6 != "" {
		script += fmt.Sprintf("add element %s m6 { %s : \"%s\" }\n", t, b.ip6, b.counter)
	}
	return script
}

// meterCommitLocked creates b (native, then the nft script; with steal, an
// address still mapped to another counter is taken over once) and publishes
// it on the TAP. On failure nothing was created and nothing is published.
func meterCommitLocked(tapName string, b *meterBinding, steal bool) {
	script := meterBindScript(b)
	out, err := meterBindTransaction(b, script)
	if err != nil && steal {
		// EEXIST: the address still maps to someone else's counter. Drop those
		// elements and retry once.
		meterNft("", "delete", "element", "inet", meterTable, "m4", "{ "+b.ip4+" }")
		if b.ip6 != "" {
			meterNft("", "delete", "element", "inet", meterTable, "m6", "{ "+b.ip6+" }")
		}
		out, err = meterNft(script, "-f", "-")
	}
	if err != nil {
		log.Printf("[netmeter] WARN bind %s tap=%s ip=%s: %v: %s", b.sandboxID, tapName, b.ip4, err, bytes.TrimSpace(out))
		// The transaction is atomic, so nothing was created.
		return
	}
	meterPublishLocked(tapName, b)
}

// meterPublishLocked records a created binding as the TAP's and its addresses'.
func meterPublishLocked(tapName string, b *meterBinding) {
	meter.byTap[tapName] = b
	meter.owner[b.ip4] = b.counter
	if b.ip6 != "" {
		meter.owner[b.ip6] = b.counter
	}
}

// meterReleaseTap is the final read, spool and delete of a TAP's counter, in
// the plain lock order: a resume clearing its own TAP's previous life.
func meterReleaseTap(tapName string) {
	meter.Lock()
	meterReleaseLocked(tapName)
}

// meterReleaseTapBehindStarts is teardownTAP's half. Its three nft processes
// let a queued start's one-millisecond bind go first (netlocks_create_first.go).
func meterReleaseTapBehindStarts(tapName string) {
	meter.LockBehindStarts()
	meterReleaseLocked(tapName)
}

// meterReleaseLocked does the release and unlocks meter.
func meterReleaseLocked(tapName string) {
	defer meter.Unlock()
	b := meter.byTap[tapName]
	if b == nil {
		return
	}
	delete(meter.byTap, tapName)
	meterFinalizeLocked(b, "teardown")
}

// meterFinalizeLocked retires one counter. The elements go FIRST, so the read
// that follows is exact; the counter is deleted only once its final record is
// durably on disk. A failed spool write leaves the counter in the kernel,
// unowned, for the next reconcile to finalize again.
func meterFinalizeLocked(b *meterBinding, why string) {
	// Both elements in one transaction: each nft commit is 25-30 ms on a dev
	// host, and this runs in every stop's teardown. One that fails (an element
	// already gone) leaves the other to go on its own.
	var dels []string
	for _, a := range []struct{ set, ip string }{{"m4", b.ip4}, {"m6", b.ip6}} {
		if a.ip == "" || meter.owner[a.ip] != b.counter {
			continue
		}
		delete(meter.owner, a.ip)
		dels = append(dels, fmt.Sprintf("delete element inet %s %s { %s }", meterTable, a.set, a.ip))
	}
	// The next guest on these addresses is sampled again.
	dels = append(dels, flowUnquietDels(b)...)
	if len(dels) > 1 {
		if _, err := meterNft(strings.Join(dels, "\n")+"\n", "-f", "-"); err == nil {
			dels = nil
		}
	}
	for _, d := range dels {
		meterNft("", strings.Fields(d)...)
	}
	n, ok := readMeterCounter(b.counter)
	if !ok {
		// Gone already (operator flush). Its last report stands.
		return
	}
	if n > 0 {
		if err := meterSpoolAppend(meterRecord{SandboxID: b.sandboxID, Epoch: b.epoch, EgressBytes: n, Final: true, At: time.Now().Unix()}); err != nil {
			log.Printf("[netmeter] ERROR spool final %s/%s (%d bytes, %s): %v; counter kept for retry", b.sandboxID, b.epoch, n, why, err)
			return
		}
	}
	if out, err := meterNft("", "delete", "counter", "inet", meterTable, b.counter); err != nil {
		// Still referenced (an element we did not own points at it). The final
		// is spooled; the reconcile retries the delete.
		log.Printf("[netmeter] WARN delete counter %s: %v: %s", b.counter, err, bytes.TrimSpace(out))
	}
}

// ─────────────────────────── reconcile ───────────────────────────

type meterVM struct{ tap, ip string }

// netMeterReconcile self-heals the table and reconciles kernel counters with
// the VMs this agent runs. Boot (after recovery) and the 60 s guard tick.
//
//   - a binding whose TAP is gone is finalized (a teardown path that skipped
//     teardownTAP);
//   - a binding whose counter is gone (operator flush) is dropped, and the VM
//     rebound under a new epoch;
//   - a counter nobody owns (a previous agent process made it) is ADOPTED by
//     its running sandbox, left alone while its sandbox is pending recovery,
//     and otherwise finalized;
//   - a running VM with no binding is bound under a new epoch.
func netMeterReconcile() {
	// Snapshot the VMs BEFORE taking meter: teardownTAP runs under callers'
	// locks and takes meter, so meter must never wait on vmsMu.
	running := map[string]meterVM{}
	vmsMu.Lock()
	for id, v := range vms {
		if v != nil && v.tapName != "" && v.ip != "" {
			running[id] = meterVM{tap: v.tapName, ip: v.ip}
		}
	}
	vmsMu.Unlock()
	pending := map[string]bool{}
	for _, id := range pendingIDs() {
		pending[id] = true
	}
	tapExists := func(tap string) bool {
		_, err := os.Stat("/sys/class/net/" + tap)
		return err == nil
	}

	meter.Lock()
	defer meter.Unlock()
	// Listed under the lock, so a binding the create path made a moment ago is
	// in the listing rather than mistaken for a vanished counter.
	st, err := ensureMeterTable()
	if err != nil {
		log.Printf("[netmeter] WARN %v", err)
		return
	}

	// The kernel is the truth for who owns which address.
	meter.owner = map[string]string{}
	for ip, n := range st.m4 {
		meter.owner[ip] = n
	}
	for ip, n := range st.m6 {
		meter.owner[ip] = n
	}

	owned := map[string]bool{}
	for tap, b := range meter.byTap {
		if _, ok := st.counters[b.counter]; !ok {
			log.Printf("[netmeter] counter %s vanished (table flushed?); rebinding %s", b.counter, b.sandboxID)
			delete(meter.byTap, tap)
			continue
		}
		if !tapExists(tap) {
			delete(meter.byTap, tap)
			meterFinalizeLocked(b, "tap gone")
			continue
		}
		owned[b.counter] = true
		// Re-point a lost element (flushed map) at its counter, never over
		// someone else's.
		for _, a := range []struct{ set, ip string }{{"m4", b.ip4}, {"m6", b.ip6}} {
			if a.ip != "" && meter.owner[a.ip] == "" {
				if _, err := meterNft("", "add", "element", "inet", meterTable, a.set,
					fmt.Sprintf("{ %s : \"%s\" }", a.ip, b.counter)); err == nil {
					meter.owner[a.ip] = b.counter
				}
			}
		}
	}

	// Unowned counters: adopt the one each running VM's address points at.
	var orphans []string
	for name := range st.counters {
		if !owned[name] {
			orphans = append(orphans, name)
		}
	}
	sort.Strings(orphans)
	for _, name := range orphans {
		sid, epoch, ok := parseMeterCounterName(name)
		if !ok {
			continue // not ours; never touch it
		}
		vm, isRunning := running[sid]
		if isRunning && meter.byTap[vm.tap] == nil && st.m4[vm.ip] == name && tapExists(vm.tap) {
			b := &meterBinding{sandboxID: sid, epoch: epoch, counter: name, ip4: vm.ip}
			if v6, ok := l2iso.GuestIP6(vm.ip); ok {
				b.ip6 = v6
			}
			meter.byTap[vm.tap] = b
			owned[name] = true
			continue
		}
		if pending[sid] && !isRunning {
			continue // recovery may still bring it back with this counter
		}
		if isRunning && meter.byTap[vm.tap] == nil && st.m4[vm.ip] == "" {
			// Running, its address unmapped: adopt it and restore the mapping.
			b := &meterBinding{sandboxID: sid, epoch: epoch, counter: name}
			meter.byTap[vm.tap] = b
			owned[name] = true
			continue
		}
		// Addresses for the element cleanup: whatever the kernel maps to it.
		b := &meterBinding{sandboxID: sid, epoch: epoch, counter: name}
		for ip, n := range st.m4 {
			if n == name {
				b.ip4 = ip
			}
		}
		for ip, n := range st.m6 {
			if n == name {
				b.ip6 = ip
			}
		}
		meterFinalizeLocked(b, "orphaned")
	}

	// Running VMs with no binding: bind (or finish an adoption above).
	ids := make([]string, 0, len(running))
	for id := range running {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		vm := running[id]
		b := meter.byTap[vm.tap]
		if b != nil && b.ip4 == "" {
			// Adopted without an address: map it now.
			b.ip4 = vm.ip
			script := fmt.Sprintf("add element inet %s m4 { %s : \"%s\" }\n", meterTable, vm.ip, b.counter)
			if v6, ok := l2iso.GuestIP6(vm.ip); ok {
				b.ip6 = v6
				script += fmt.Sprintf("add element inet %s m6 { %s : \"%s\" }\n", meterTable, v6, b.counter)
			}
			if out, err := meterNft(script, "-f", "-"); err != nil {
				log.Printf("[netmeter] WARN map adopted %s: %v: %s", b.counter, err, bytes.TrimSpace(out))
			} else {
				meter.owner[b.ip4] = b.counter
				if b.ip6 != "" {
					meter.owner[b.ip6] = b.counter
				}
			}
			continue
		}
		if b == nil && tapExists(vm.tap) {
			meterBindLocked(id, vm.tap, vm.ip, false)
		}
	}
}

// ─────────────────────────── spool ───────────────────────────

// meterRecord is one wire record, and one spool line (At only on the spool).
type meterRecord struct {
	SandboxID   string `json:"sandboxId"`
	Epoch       string `json:"epoch"`
	EgressBytes uint64 `json:"egressBytes"`
	// ResidentialBytes is set only on residential records (an "rp" epoch, see
	// upstream.go), whose EgressBytes is always 0.
	ResidentialBytes uint64 `json:"residentialBytes,omitempty"`
	Final            bool   `json:"final,omitempty"`
	At               int64  `json:"at,omitempty"`
}

type meterKey struct{ sandboxID, epoch string }

var meterSpoolMu sync.Mutex

func meterSpoolPath() string { return filepath.Join(dataRoot, "net-meter", "final.jsonl") }

// meterSpoolAppend durably appends one final record.
func meterSpoolAppend(r meterRecord) error {
	meterSpoolMu.Lock()
	defer meterSpoolMu.Unlock()
	p := meterSpoolPath()
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		return err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	line, _ := json.Marshal(r)
	if _, err := f.Write(append(line, '\n')); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// meterSpoolLoad reads the spool, keeping the largest record per key and
// dropping anything past the age bound. Caller holds meterSpoolMu.
func meterSpoolLoadLocked(now time.Time) (recs []meterRecord, dropped int, err error) {
	f, err := os.Open(meterSpoolPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil, 0, nil
	}
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	best := map[meterKey]meterRecord{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 4096), 1<<20)
	for sc.Scan() {
		var r meterRecord
		if json.Unmarshal(sc.Bytes(), &r) != nil || r.SandboxID == "" || r.Epoch == "" {
			continue // a torn tail line from a crash mid-write
		}
		if r.At > 0 && now.Sub(time.Unix(r.At, 0)) > meterSpoolMaxAge {
			dropped++
			continue
		}
		k := meterKey{r.SandboxID, r.Epoch}
		// A residential record carries its count in ResidentialBytes, so compare
		// the sum: EgressBytes alone kept the first residential line, not the largest.
		if prev, ok := best[k]; !ok || r.EgressBytes+r.ResidentialBytes > prev.EgressBytes+prev.ResidentialBytes {
			best[k] = r
		}
	}
	for _, r := range best {
		recs = append(recs, r)
	}
	sort.Slice(recs, func(i, j int) bool { return recs[i].At < recs[j].At })
	if len(recs) > meterSpoolMaxRecs {
		dropped += len(recs) - meterSpoolMaxRecs
		recs = recs[len(recs)-meterSpoolMaxRecs:]
	}
	return recs, dropped, sc.Err()
}

// meterSpoolRewriteLocked replaces the spool with recs (tmp + rename).
func meterSpoolRewriteLocked(recs []meterRecord) error {
	p := meterSpoolPath()
	if len(recs) == 0 {
		err := os.Remove(p)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	var buf bytes.Buffer
	for _, r := range recs {
		line, _ := json.Marshal(r)
		buf.Write(line)
		buf.WriteByte('\n')
	}
	tmp := p + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if _, err := f.Write(buf.Bytes()); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

// meterSpoolPending returns the spooled finals, compacting the file (dedupe +
// age bound) as it goes.
func meterSpoolPending(now time.Time) []meterRecord {
	meterSpoolMu.Lock()
	defer meterSpoolMu.Unlock()
	recs, dropped, err := meterSpoolLoadLocked(now)
	if err != nil {
		log.Printf("[netmeter] WARN read spool: %v", err)
	}
	if dropped > 0 {
		log.Printf("[netmeter] ERROR dropped %d unacked final egress record(s) past the spool bound (%s / %d records); those bytes are unbilled",
			dropped, meterSpoolMaxAge, meterSpoolMaxRecs)
		if err := meterSpoolRewriteLocked(recs); err != nil {
			log.Printf("[netmeter] WARN compact spool: %v", err)
		}
	}
	return recs
}

// meterSpoolAck removes acked finals, given the value each ack was for.
// Re-reads under the lock, so a record appended since the send survives,
// including a larger final for an acked key (a residential counter's last
// connection closing after the stop's final, upstream.go).
func meterSpoolAck(acked map[meterKey]uint64, now time.Time) error {
	if len(acked) == 0 {
		return nil
	}
	meterSpoolMu.Lock()
	defer meterSpoolMu.Unlock()
	recs, _, err := meterSpoolLoadLocked(now)
	if err != nil {
		return err
	}
	keep := recs[:0]
	for _, r := range recs {
		if sent, ok := acked[meterKey{r.SandboxID, r.Epoch}]; !ok || r.EgressBytes+r.ResidentialBytes > sent {
			keep = append(keep, r)
		}
	}
	return meterSpoolRewriteLocked(keep)
}

// ─────────────────────────── reporter ───────────────────────────

type meterAckResp struct {
	Acked []struct {
		SandboxID string `json:"sandboxId"`
		Epoch     string `json:"epoch"`
	} `json:"acked"`
}

// meterAck is the last value the control plane acked for a live counter, and when.
type meterAck struct {
	bytes uint64
	at    time.Time
}

var (
	meterLastAcked   = map[meterKey]meterAck{} // reporter goroutine only
	meterPostFailing bool
)

// meterLiveRecords turns a counter listing into wire records. Zero counters
// and counters acked at their current value within meterRefreshEvery are
// skipped: the CP keeps the cumulative cursor, so resending an unchanged value
// buys nothing but keeping that cursor from being pruned.
func meterLiveRecords(st *meterState, lastAcked map[meterKey]meterAck, now time.Time) []meterRecord {
	var out []meterRecord
	for name, n := range st.counters {
		sid, epoch, ok := parseMeterCounterName(name)
		if !ok || n == 0 {
			continue
		}
		if a, ok := lastAcked[meterKey{sid, epoch}]; ok && a.bytes == n && now.Sub(a.at) < meterRefreshEvery {
			continue
		}
		out = append(out, meterRecord{SandboxID: sid, Epoch: epoch, EgressBytes: n})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].SandboxID != out[j].SandboxID {
			return out[i].SandboxID < out[j].SandboxID
		}
		return out[i].Epoch < out[j].Epoch
	})
	return out
}

// meterReportOnce sends every live counter and every spooled final. A spooled
// final is deleted only once acked. Any failure (network, 403 on an
// allowlist-less CP, 404 on an older CP, 5xx) keeps everything for next tick.
func meterReportOnce(now time.Time) {
	if hostID == "" {
		return
	}
	st, err := listMeterState()
	if err != nil && !errors.Is(err, errMeterNoTable) {
		log.Printf("[netmeter] WARN list counters: %v", err)
	}
	// The same listing carries the flow sampler's sets; it reports after this.
	defer flowReportOnce(st, now)
	var live []meterRecord
	if st != nil {
		live = meterLiveRecords(st, meterLastAcked, now)
		// Forget keys whose counter is gone; a final carries them now.
		for k := range meterLastAcked {
			if isResiEpoch(k.epoch) {
				continue
			}
			if n, ok := meterCounterName(k.sandboxID, k.epoch); !ok || st.counters[n] == 0 {
				delete(meterLastAcked, k)
			}
		}
	}
	for k := range meterLastAcked {
		if isResiEpoch(k.epoch) && !residentialEpochLive(k.sandboxID, k.epoch) {
			delete(meterLastAcked, k)
		}
	}
	live = append(live, residentialLiveRecords(meterLastAcked, now)...)
	finals := meterSpoolPending(now)
	for i := range finals {
		finals[i].At = 0 // spool bookkeeping, not wire
	}
	all := append(finals, live...)
	path := fmt.Sprintf("/internal/hosts/%s/net-usage", hostID)
	for len(all) > 0 {
		n := len(all)
		if n > meterBatchMax {
			n = meterBatchMax
		}
		batch := all[:n]
		all = all[n:]
		var resp meterAckResp
		status, err := cpPostStatus(path, map[string]any{"agentInstanceId": agentInstanceID, "records": batch}, &resp, 20*time.Second)
		if err != nil {
			if !meterPostFailing {
				meterPostFailing = true
				hint := ""
				if status == http.StatusNotFound || status == http.StatusForbidden {
					hint = " (control plane without the net-usage route?)"
				}
				log.Printf("[netmeter] WARN report failed%s: %v; keeping %d record(s) for retry", hint, err, len(batch)+len(all))
			}
			return
		}
		if meterPostFailing {
			meterPostFailing = false
			log.Printf("[netmeter] report recovered")
		}
		acked := map[meterKey]bool{}
		for _, a := range resp.Acked {
			acked[meterKey{a.SandboxID, a.Epoch}] = true
		}
		var finalAcks = map[meterKey]uint64{}
		for _, r := range batch {
			k := meterKey{r.SandboxID, r.Epoch}
			if !acked[k] {
				continue
			}
			if r.Final {
				finalAcks[k] = r.EgressBytes + r.ResidentialBytes
			} else {
				meterLastAcked[k] = meterAck{bytes: r.EgressBytes + r.ResidentialBytes, at: now}
			}
		}
		if err := meterSpoolAck(finalAcks, now); err != nil {
			log.Printf("[netmeter] WARN spool ack: %v", err)
		}
	}
}

func netMeterReportLoop() {
	t := time.NewTicker(meterReportEvery)
	defer t.Stop()
	for range t.C {
		meterReportOnce(time.Now())
	}
}
