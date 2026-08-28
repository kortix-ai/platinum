package main

// Shared Volume host capability advertisement.
//
// The fingerprint deliberately excludes credentials. It binds only the four
// non-secret coordinates that decide which object namespace this host mounts.
// A host with valid credentials for a different bucket or prefix must not be
// eligible: it would present an empty/wrong filesystem while the CP reported a
// successful attachment.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const sharedVolumeHostWireVersion = 1
const sharedVolumeRcloneVersion = "v1.75.0"

var sharedVolumeRcloneProbe struct {
	sync.Mutex
	path    string
	size    int64
	mtimeNS int64
	mode    os.FileMode
	valid   bool
}

// The rollout gate reads this transition-only journal record after a successful
// control-plane request.  Logging the locally computed probe before the CP
// accepts it would make a broken token/route look like a ready host; logging it
// on every five-second beat would make the only useful event impossible to find.
var acceptedSharedVolumeCapability struct {
	sync.Mutex
	seen               bool
	version            int
	fingerprint        string
	gatewayV           int
	gatewayFingerprint string
	reason             string
}

var (
	sharedVolumeRcloneLookPath      = exec.LookPath
	sharedVolumeRcloneStat          = os.Stat
	sharedVolumeRcloneCommandOutput = func(ctx context.Context, path string, args ...string) ([]byte, error) {
		return exec.CommandContext(ctx, path, args...).Output()
	}
)

func validSharedVolumeNamespaceFingerprint(value string) bool {
	if len(value) != sha256.Size*2 {
		return false
	}
	for _, c := range value {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func canonicalSharedVolumeEndpoint(endpoint string) (string, error) {
	raw := strings.TrimSpace(endpoint)
	if raw == "" {
		return "", fmt.Errorf("shared-volume endpoint is empty")
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Hostname() == "" || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("shared-volume endpoint is invalid")
	}
	scheme := strings.ToLower(u.Scheme)
	hostname := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	host := hostname
	if strings.Contains(hostname, ":") {
		host = "[" + hostname + "]"
	}
	if port != "" {
		host = net.JoinHostPort(hostname, port)
	}
	return scheme + "://" + host + strings.TrimRight(u.EscapedPath(), "/"), nil
}

func sharedVolumeConfigFingerprint(c sharedVolumeConfig) (string, error) {
	endpoint, err := canonicalSharedVolumeEndpoint(c.Endpoint)
	if err != nil {
		return "", err
	}
	fields := []string{
		endpoint,
		strings.TrimSpace(c.Region),
		strings.TrimSpace(c.Bucket),
		strings.Trim(strings.TrimSpace(c.Prefix), "/"),
	}
	framed := make([]string, 0, len(fields))
	for _, field := range fields {
		if field == "" || strings.ContainsRune(field, '\x00') {
			return "", fmt.Errorf("shared-volume storage coordinate is invalid")
		}
		framed = append(framed, strconv.Itoa(len([]byte(field)))+":"+field)
	}
	sum := sha256.Sum256([]byte(strings.Join(framed, "|")))
	return hex.EncodeToString(sum[:]), nil
}

// sharedVolumeScopedRuntimeAvailable is intentionally tiny but centralizes the
// admission boundary: Shared attachment processes are supported only when the
// same pt-vms.slice scope mechanism that contains CH is live.
func sharedVolumeScopedRuntimeAvailable() bool { return useSystemdRun() }

func sharedVolumeAttachmentRootReadyForOwner(root string, uid, gid uint32) bool {
	info, err := os.Lstat(filepath.Join(root, "shared-volumes", "attachments"))
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm() != 0o700 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == uid && stat.Gid == gid
}

func sharedVolumeAttachmentRootReady(root string) bool {
	return sharedVolumeAttachmentRootReadyForOwner(root, 0, 0)
}

func sharedVolumeAppArmorRuleReady(root, profilePath, localRulePath string, parserAvailable bool) bool {
	if !parserAvailable {
		return true
	}
	if _, err := os.Stat(profilePath); os.IsNotExist(err) {
		return true
	} else if err != nil {
		return false
	}
	rule, err := os.ReadFile(localRulePath)
	return err == nil &&
		bytes.Contains(rule, []byte("# BEGIN PLATINUM SHARED VOLUMES")) &&
		bytes.Contains(rule, []byte(filepath.Join(root, "shared-volumes", "attachments")+"/**/mount/"))
}

func sharedVolumeCapabilityForBeat() (int, string) {
	version, fingerprint, _ := sharedVolumeCapabilityForBeatReason()
	return version, fingerprint
}

// sharedVolumeCapabilityForBeatReason keeps capability diagnostics structured
// and non-secret.  The string is published only after the CP accepts the same
// body, and only when the capability/reason transitions; no provider endpoint,
// path, credential, or raw OS error is ever logged.
func sharedVolumeCapabilityForBeatReason() (int, string, string) {
	// Shared rclone processes are tenant-facing and must never inherit the
	// host-agent's service cgroup. useSystemdRun is true only after the startup
	// probe proved both systemd-run and the provisioned pt-vms.slice are ready.
	// Keep ordinary sandbox capability independent, but advertise no Shared
	// capability until that hard resource boundary exists.
	if !sharedVolumeScopedRuntimeAvailable() {
		return 0, "", "runtime-scope-unavailable"
	}
	cfg, err := sharedVolumeConfigFromEnv()
	if err != nil {
		return 0, "", "storage-config-invalid"
	}
	// Configuration alone is not a mount capability. Keep a partially
	// provisioned host eligible for ordinary sandboxes while making Shared
	// placement fail closed until every local runtime prerequisite exists.
	if !sharedVolumeRcloneCompatible() {
		return 0, "", "rclone-incompatible"
	}
	if _, err := exec.LookPath("fusermount3"); err != nil {
		return 0, "", "fusermount3-missing"
	}
	if info, err := os.Stat("/dev/fuse"); err != nil || info.Mode()&os.ModeDevice == 0 || info.Mode()&os.ModeCharDevice == 0 {
		return 0, "", "fuse-device-unavailable"
	}
	if info, err := os.Stat("/usr/local/bin/virtiofsd"); err != nil || info.IsDir() || info.Mode()&0o111 == 0 {
		return 0, "", "virtiofsd-unavailable"
	}
	root, err := filepath.Abs(dataRoot)
	if err != nil || root == string(filepath.Separator) || filepath.Clean(dataRoot) != dataRoot {
		return 0, "", "data-root-invalid"
	}
	if info, err := os.Stat(root); err != nil || !info.IsDir() {
		return 0, "", "data-root-unavailable"
	}
	if !sharedVolumeAttachmentRootReady(root) {
		return 0, "", "attachment-root-unavailable"
	}
	// Ubuntu confines the setuid fusermount3 helper. A package/profile update
	// can remove our local include after an otherwise successful rollout; keep
	// advertising ordinary host readiness but retract Shared eligibility until
	// the idempotent reconciler restores and smoke-tests the narrow rule.
	_, parserErr := exec.LookPath("apparmor_parser")
	if !sharedVolumeAppArmorRuleReady(root, "/etc/apparmor.d/fusermount3", "/etc/apparmor.d/local/fusermount3", parserErr == nil) {
		return 0, "", "apparmor-rule-unavailable"
	}
	fingerprint, err := sharedVolumeConfigFingerprint(cfg)
	if err != nil {
		return 0, "", "storage-fingerprint-invalid"
	}
	return sharedVolumeHostWireVersion, fingerprint, "ready"
}

// sharedVolumeRcloneCompatible is cached by executable identity. Fleet deploys
// do not necessarily rerun host-install.sh, so PATH presence alone would let
// Ubuntu's legacy rclone 1.60 advertise v1 even though it cannot implement the
// cache/RC contract used by Shared mounts. The attach-time namespace check calls
// sharedVolumeCapabilityForBeat again, closing heartbeat-to-launch drift.
func sharedVolumeRcloneCompatible() bool {
	path, err := sharedVolumeRcloneLookPath("rclone")
	if err != nil {
		return false
	}
	info, err := sharedVolumeRcloneStat(path)
	if err != nil || info.IsDir() || info.Mode()&0o111 == 0 {
		return false
	}
	sharedVolumeRcloneProbe.Lock()
	defer sharedVolumeRcloneProbe.Unlock()
	mtimeNS := info.ModTime().UnixNano()
	if sharedVolumeRcloneProbe.path == path && sharedVolumeRcloneProbe.size == info.Size() && sharedVolumeRcloneProbe.mtimeNS == mtimeNS && sharedVolumeRcloneProbe.mode == info.Mode() {
		return sharedVolumeRcloneProbe.valid
	}
	valid := false
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	versionOut, versionErr := sharedVolumeRcloneCommandOutput(ctx, path, "version")
	if versionErr == nil {
		firstLine := strings.TrimSpace(strings.SplitN(string(versionOut), "\n", 2)[0])
		if firstLine == "rclone "+sharedVolumeRcloneVersion {
			mountHelpOut, mountHelpErr := sharedVolumeRcloneCommandOutput(ctx, path, "mount", "--help")
			globalHelpOut, globalHelpErr := sharedVolumeRcloneCommandOutput(ctx, path, "help", "flags")
			valid = mountHelpErr == nil && globalHelpErr == nil &&
				bytes.Contains(mountHelpOut, []byte("--vfs-handle-caching")) &&
				bytes.Contains(globalHelpOut, []byte("--rc-addr"))
		}
	}
	sharedVolumeRcloneProbe.path = path
	sharedVolumeRcloneProbe.size = info.Size()
	sharedVolumeRcloneProbe.mtimeNS = mtimeNS
	sharedVolumeRcloneProbe.mode = info.Mode()
	sharedVolumeRcloneProbe.valid = valid
	return valid
}

// addSharedVolumeCapability must be called by register and every sender that
// reuses the heartbeat endpoint. The CP replaces these columns on every beat;
// nil is intentional and retracts a stale capability after rollback/config
// breakage. The payload carries neither credentials nor raw S3 coordinates.
func addSharedVolumeCapability(body map[string]any) string {
	version, fingerprint, reason := sharedVolumeCapabilityForBeatReason()
	body["sharedVolumeV"] = version
	// Explicit opt-in is required in addition to every ordinary Shared runtime
	// prerequisite. The shipped/default environment reports v0/null, so landing
	// this binary cannot admit mounted writes on its own.
	body["sharedVolumeWriteGatewayV"] = 0
	body["sharedVolumeWriteGatewayFingerprint"] = nil
	if fingerprint == "" {
		body["sharedVolumeConfigFingerprint"] = nil
		return reason
	}
	body["sharedVolumeConfigFingerprint"] = fingerprint
	if version == sharedVolumeHostWireVersion && os.Geteuid() == 0 && os.Getenv("PT_SHARED_VOLUME_WRITE_GATEWAY_ADVERTISE_V1") == "1" {
		cfg, err := sharedVolumeConfigFromEnv()
		if err == nil {
			if gatewayFingerprint, gatewayErr := sharedVolumeWriteGatewayFingerprint(cfg); gatewayErr == nil {
				body["sharedVolumeWriteGatewayV"] = sharedVolumeWriteGatewayVersion
				body["sharedVolumeWriteGatewayFingerprint"] = gatewayFingerprint
			}
		}
	}
	return reason
}

// noteAcceptedSharedVolumeCapability records only an accepted capability
// transition. The body contains solely versions and SHA-256 fingerprints; it
// must never grow storage coordinates, credentials, attachment IDs, or paths.
func noteAcceptedSharedVolumeCapability(body map[string]any, reason string) {
	version, _ := body["sharedVolumeV"].(int)
	fingerprint, _ := body["sharedVolumeConfigFingerprint"].(string)
	gatewayV, _ := body["sharedVolumeWriteGatewayV"].(int)
	gatewayFingerprint, _ := body["sharedVolumeWriteGatewayFingerprint"].(string)
	if version == 0 {
		fingerprint = ""
	}
	if gatewayV == 0 {
		gatewayFingerprint = ""
	}
	if reason == "" {
		reason = "unknown"
	}
	acceptedSharedVolumeCapability.Lock()
	changed := !acceptedSharedVolumeCapability.seen ||
		acceptedSharedVolumeCapability.version != version ||
		acceptedSharedVolumeCapability.fingerprint != fingerprint ||
		acceptedSharedVolumeCapability.gatewayV != gatewayV ||
		acceptedSharedVolumeCapability.gatewayFingerprint != gatewayFingerprint ||
		acceptedSharedVolumeCapability.reason != reason
	acceptedSharedVolumeCapability.seen = true
	acceptedSharedVolumeCapability.version = version
	acceptedSharedVolumeCapability.fingerprint = fingerprint
	acceptedSharedVolumeCapability.gatewayV = gatewayV
	acceptedSharedVolumeCapability.gatewayFingerprint = gatewayFingerprint
	acceptedSharedVolumeCapability.reason = reason
	acceptedSharedVolumeCapability.Unlock()
	if !changed {
		return
	}
	storage := "null"
	if fingerprint != "" {
		storage = fingerprint
	}
	gateway := "null"
	if gatewayFingerprint != "" {
		gateway = gatewayFingerprint
	}
	log.Printf("[shared-volume] capability heartbeat accepted: sharedVolumeV=%d storageFingerprint=%s gatewayV=%d gatewayFingerprint=%s reason=%s", version, storage, gatewayV, gateway, reason)
}
