package main

// The RW gateway is deliberately an in-process, loopback-only S3 reverse
// proxy.  It is the sole component that holds PT_VOLUME_S3 credentials for a
// mounted writer.  rclone gets a freshly-generated local SigV4 identity and
// can therefore neither learn nor use a provider endpoint directly.

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/minio/minio-go/v7/pkg/signer"
)

const sharedVolumeWriteGatewayVersion = 1

// v1 deliberately permits only virtual multipart writes. rclone receives a
// CP-issued upload identity before it can stage file bytes; this is what makes
// same-path retries distinguishable from a second logical write without a
// forked rclone protocol.
const (
	sharedVolumeGatewaySpoolMaxBytes     int64 = 1 << 30
	sharedVolumeGatewayPartMaxBytes      int64 = 256 << 20
	sharedVolumeGatewayHostSpoolDefault  int64 = 4 << 30
	sharedVolumeGatewayHostActiveDefault       = 8
)

var (
	sharedVolumeGatewayHostSpoolMaxBytes    = sharedVolumeGatewayHostSpoolDefault
	sharedVolumeGatewayHostMaxActiveUploads = sharedVolumeGatewayHostActiveDefault
)

// The host-wide budget is a real shared resource across attachment-local
// gateways. The mutex protects only an atomic admission snapshot plus pending
// reservations. It is never held across S3/CP calls, body reads, fsync, or
// directory scans. A reservation is released only after its bytes/upload slot
// have durable spool evidence (and are therefore visible to the next scan), or
// after the operation fails.
var (
	sharedVolumeGatewayBudgetMu             sync.Mutex
	sharedVolumeGatewayPendingSpoolBytes    int64
	sharedVolumeGatewayPendingActiveUploads int
	sharedVolumeGatewayPendingBySpoolRoot   = map[string]int64{}
)

type sharedVolumeGatewayBudgetReservation struct {
	spoolRoot string
	bytes     int64
	upload    bool
	once      sync.Once
}

func (r *sharedVolumeGatewayBudgetReservation) release() {
	if r == nil {
		return
	}
	r.once.Do(func() {
		sharedVolumeGatewayBudgetMu.Lock()
		sharedVolumeGatewayPendingSpoolBytes -= r.bytes
		sharedVolumeGatewayPendingBySpoolRoot[r.spoolRoot] -= r.bytes
		if sharedVolumeGatewayPendingBySpoolRoot[r.spoolRoot] == 0 {
			delete(sharedVolumeGatewayPendingBySpoolRoot, r.spoolRoot)
		}
		if r.upload {
			sharedVolumeGatewayPendingActiveUploads--
		}
		sharedVolumeGatewayBudgetMu.Unlock()
	})
}

// sharedVolumeGatewayHeartbeatMetrics contains only bounded aggregate
// telemetry. It is safe to publish in a host heartbeat: no tenant, bucket,
// object key, endpoint, credential, header, or file content crosses the
// boundary. Counters are process-lifetime values; gauges are sampled from the
// durable attachment roots on each heartbeat.
type sharedVolumeGatewayHeartbeatMetrics struct {
	Requests       uint64 `json:"requests"`
	ReadRequests   uint64 `json:"readRequests"`
	WriteRequests  uint64 `json:"writeRequests"`
	Errors         uint64 `json:"errors"`
	RejectedWrites uint64 `json:"rejectedWrites"`
	LatencyMicros  uint64 `json:"latencyMicros"`
	ActiveUploads  int64  `json:"activeUploads"`
	SpoolBytes     int64  `json:"spoolBytes"`
	CacheBytes     int64  `json:"cacheBytes"`
}

var sharedVolumeGatewayMetricCounters struct {
	requests       atomic.Uint64
	readRequests   atomic.Uint64
	writeRequests  atomic.Uint64
	errors         atomic.Uint64
	rejectedWrites atomic.Uint64
	latencyMicros  atomic.Uint64
}

func recordSharedVolumeGatewayRequest(mutation bool, status int, elapsed time.Duration) {
	sharedVolumeGatewayMetricCounters.requests.Add(1)
	if mutation {
		sharedVolumeGatewayMetricCounters.writeRequests.Add(1)
	} else {
		sharedVolumeGatewayMetricCounters.readRequests.Add(1)
	}
	if status >= http.StatusInternalServerError {
		sharedVolumeGatewayMetricCounters.errors.Add(1)
	}
	if mutation && status >= http.StatusBadRequest {
		sharedVolumeGatewayMetricCounters.rejectedWrites.Add(1)
	}
	micros := elapsed.Microseconds()
	if micros < 1 {
		micros = 1
	}
	sharedVolumeGatewayMetricCounters.latencyMicros.Add(uint64(micros))
}

func resetSharedVolumeGatewayMetricsForTest() {
	sharedVolumeGatewayMetricCounters.requests.Store(0)
	sharedVolumeGatewayMetricCounters.readRequests.Store(0)
	sharedVolumeGatewayMetricCounters.writeRequests.Store(0)
	sharedVolumeGatewayMetricCounters.errors.Store(0)
	sharedVolumeGatewayMetricCounters.rejectedWrites.Store(0)
	sharedVolumeGatewayMetricCounters.latencyMicros.Store(0)
}

type sharedVolumeGatewayMetricResponseWriter struct {
	http.ResponseWriter
	status int
}

func (w *sharedVolumeGatewayMetricResponseWriter) WriteHeader(status int) {
	if w.status != 0 {
		return
	}
	w.status = status
	w.ResponseWriter.WriteHeader(status)
}

func (w *sharedVolumeGatewayMetricResponseWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(p)
}

func sharedVolumeGatewayMetricSnapshot() sharedVolumeGatewayHeartbeatMetrics {
	spoolBytes, activeUploads := sharedVolumeGatewayHostSpoolUsage()
	cacheBytes := int64(0)
	// The cache image is mounted per attachment. Statfs avoids walking tenant
	// data and remains cheap enough for the five-second heartbeat. Only active
	// in-process mounts are included; retained crash-recovery state is covered
	// by SpoolBytes and the CP's durable reservation gauges.
	sharedVolumeActive.Range(func(_, value any) bool {
		owner, ok := value.(sharedVolumeOwner)
		if !ok || owner.mount == nil || owner.mount.WriteGateway == nil {
			return true
		}
		cacheBytes += sharedVolumeGatewayFilesystemUsedBytes(sharedVolumeCacheDir(owner.mount.HostMount))
		return true
	})
	return sharedVolumeGatewayHeartbeatMetrics{
		Requests: sharedVolumeGatewayMetricCounters.requests.Load(), ReadRequests: sharedVolumeGatewayMetricCounters.readRequests.Load(),
		WriteRequests: sharedVolumeGatewayMetricCounters.writeRequests.Load(), Errors: sharedVolumeGatewayMetricCounters.errors.Load(),
		RejectedWrites: sharedVolumeGatewayMetricCounters.rejectedWrites.Load(), LatencyMicros: sharedVolumeGatewayMetricCounters.latencyMicros.Load(),
		ActiveUploads: int64(activeUploads), SpoolBytes: spoolBytes, CacheBytes: cacheBytes,
	}
}

func sharedVolumeGatewayFilesystemUsedBytes(dir string) int64 {
	var stat syscall.Statfs_t
	if dir == "" || syscall.Statfs(dir, &stat) != nil || stat.Bsize <= 0 {
		return 0
	}
	blocks := uint64(stat.Blocks)
	free := uint64(stat.Bfree)
	if free > blocks {
		return 0
	}
	usedBlocks := blocks - free
	blockSize := uint64(stat.Bsize)
	if usedBlocks > uint64(^uint64(0)/blockSize) {
		return int64(^uint64(0) >> 1)
	}
	used := usedBlocks * blockSize
	if used > uint64(^uint64(0)>>1) {
		return int64(^uint64(0) >> 1)
	}
	return int64(used)
}

// sharedVolumeWriteGatewaySession is command metadata, not a credential. The
// CP creates it when it admits the single writer; the host creates the only
// local credential after the CP accepts open.
type sharedVolumeWriteGatewaySession struct {
	SessionID             string `json:"sessionId"`
	Generation            string `json:"generation"`
	CapabilityFingerprint string `json:"capabilityFingerprint"`
}

type sharedVolumeWriteGatewayState struct {
	SessionID             string `json:"session_id"`
	CapabilityID          string `json:"capability_id"`
	Generation            string `json:"generation"`
	CapabilityFingerprint string `json:"capability_fingerprint"`
	AccessKey             string `json:"access_key"`
	SecretKey             string `json:"secret_key"`
	Address               string `json:"address"`
	SpoolDir              string `json:"spool_dir"`
}

type sharedVolumeWriteGateway struct {
	state      sharedVolumeWriteGatewayState
	config     sharedVolumeConfig
	attach     sharedVolumeGatewayAttachment
	server     *http.Server
	listener   net.Listener
	client     *http.Client
	inflight   chan struct{}
	mu         sync.Mutex
	mutationMu sync.Mutex
	closed     bool
}

type sharedVolumeGatewayAttachment struct {
	OrgID, VolumeID, AttachmentID, SandboxID, Subpath string
}

type sharedVolumeGatewayOpenResponse struct {
	CapabilityID          string `json:"capabilityId"`
	Generation            string `json:"generation"`
	CapabilityFingerprint string `json:"capabilityFingerprint"`
}

type sharedVolumeGatewayReserveResponse struct {
	OperationID     string `json:"operationId"`
	ReservationID   string `json:"reservationId"`
	State           string `json:"state"`
	VirtualUploadID string `json:"virtualUploadId"`
}

type sharedVolumeGatewayOperation struct {
	OperationKey    string
	Kind            string
	Key             string
	SourceKey       string
	Bytes           int64
	ActualBytes     int64
	ObjectDelta     int
	ExistingBytes   int64
	ExistingObject  bool
	UploadID        string
	UploadKey       string
	PartNumber      int
	CompletionParts []struct {
		PartNumber int    `json:"partNumber"`
		ETag       string `json:"etag"`
	}
}

type sharedVolumeGatewayUpload struct {
	ID                    string `json:"id"`
	Key                   string `json:"key"`
	CreateOperationKey    string `json:"create_operation_key"`
	CreateOperationID     string `json:"create_operation_id"`
	CreateReservationID   string `json:"create_reservation_id,omitempty"`
	CompleteOperationKey  string `json:"complete_operation_key,omitempty"`
	CompleteOperationID   string `json:"complete_operation_id,omitempty"`
	CompleteReservationID string `json:"complete_reservation_id,omitempty"`
	CompletionPartNumbers []int  `json:"completion_part_numbers,omitempty"`
	CompletionETag        string `json:"completion_etag,omitempty"`
	AbortOperationKey     string `json:"abort_operation_key,omitempty"`
	AbortOperationID      string `json:"abort_operation_id,omitempty"`
	AbortReservationID    string `json:"abort_reservation_id,omitempty"`
	// ProviderPhase is a write-ahead marker for the single provider staging
	// PutObject and subsequent CopyObject promotion.
	ProviderPhase string                          `json:"provider_phase,omitempty"`
	ProviderETag  string                          `json:"provider_etag,omitempty"`
	Phase         string                          `json:"phase"`
	Parts         map[int]sharedVolumeGatewayPart `json:"parts"`
	// PendingParts are locally durable candidate revisions.  A candidate is
	// deliberately not made current (and the prior spool is not removed) until
	// the CP has atomically promoted its reservation.
	PendingParts map[int]sharedVolumeGatewayPart `json:"pending_parts,omitempty"`
	// ReservePendingParts are fsync'd before the CP reservation request. They
	// close the crash window where a durable body existed but the host had not
	// yet persisted the operation/reservation IDs returned by CP.
	ReservePendingParts map[int]sharedVolumeGatewayPart `json:"reserve_pending_parts,omitempty"`
	Metadata            map[string]string               `json:"metadata,omitempty"`
}

type sharedVolumeGatewayPart struct {
	Number        int    `json:"number"`
	Bytes         int64  `json:"bytes"`
	SHA256        string `json:"sha256"`
	ETag          string `json:"etag"`
	OperationKey  string `json:"operation_key"`
	OperationID   string `json:"operation_id"`
	ReservationID string `json:"reservation_id,omitempty"`
	SpoolPath     string `json:"spool_path"`
}

// sharedVolumeGatewayCreateIntent is the durable identity for the S3
// CreateMultipartUpload response. rclone has no request-id for that call; if
// it loses the response and retries the same key, replaying this WAL record is
// the only safe way to avoid creating a second logical upload.
type sharedVolumeGatewayCreateIntent struct {
	Key             string            `json:"key"`
	OperationKey    string            `json:"operation_key"`
	OperationID     string            `json:"operation_id,omitempty"`
	ReservationID   string            `json:"reservation_id,omitempty"`
	VirtualUploadID string            `json:"virtual_upload_id,omitempty"`
	ExistingBytes   int64             `json:"existing_bytes"`
	ExistingObject  bool              `json:"existing_object"`
	Phase           string            `json:"phase"`
	Metadata        map[string]string `json:"metadata,omitempty"`
}

func sharedVolumeGatewaySpoolDir(attachmentID string) string {
	return filepath.Join(
		sharedVolumeCacheDir(filepath.Join(sharedVolumeAttachmentDir(attachmentID), "mount")),
		"write-gateway-spool",
	)
}

func (g *sharedVolumeWriteGateway) spoolRoot() string {
	if g.state.SpoolDir != "" {
		return g.state.SpoolDir
	}
	return sharedVolumeGatewaySpoolDir(g.attach.AttachmentID)
}

func sharedVolumeGatewayUploadPath(attachmentID, uploadID string) string {
	return filepath.Join(sharedVolumeGatewaySpoolDir(attachmentID), uploadID+".json")
}

func sharedVolumeGatewayPartPath(attachmentID, uploadID string, part int, revision string) string {
	return filepath.Join(sharedVolumeGatewaySpoolDir(attachmentID), uploadID, fmt.Sprintf("%05d-%s.part", part, revision))
}

func validSharedVolumeGatewayLocalID(id string) bool {
	if len(id) == 0 || len(id) > 160 {
		return false
	}
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			continue
		}
		return false
	}
	return true
}

func fsyncGatewayJSON(filename string, value any) error {
	b, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(filename), 0o700); err != nil {
		return err
	}
	tmp := filename + ".new"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, filename); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(filename))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (g *sharedVolumeWriteGateway) loadUpload(id string) (sharedVolumeGatewayUpload, error) {
	var upload sharedVolumeGatewayUpload
	if !validSharedVolumeGatewayLocalID(id) {
		return upload, fmt.Errorf("invalid virtual multipart upload id")
	}
	b, err := os.ReadFile(filepath.Join(g.spoolRoot(), id+".json"))
	if err != nil {
		return upload, err
	}
	if err := json.Unmarshal(b, &upload); err != nil {
		return upload, err
	}
	if upload.ID == "" || upload.Key == "" || upload.Parts == nil {
		return upload, fmt.Errorf("invalid virtual multipart spool state")
	}
	return upload, nil
}

func (g *sharedVolumeWriteGateway) saveUpload(upload sharedVolumeGatewayUpload) error {
	if !validSharedVolumeGatewayLocalID(upload.ID) {
		return fmt.Errorf("invalid virtual multipart upload id")
	}
	return fsyncGatewayJSON(filepath.Join(g.spoolRoot(), upload.ID+".json"), upload)
}

func (g *sharedVolumeWriteGateway) removeUploadSpoolParts(uploadID string) error {
	if !validSharedVolumeGatewayLocalID(uploadID) {
		return fmt.Errorf("invalid virtual multipart upload id")
	}
	if err := os.RemoveAll(filepath.Join(g.spoolRoot(), uploadID)); err != nil {
		return err
	}
	dir, err := os.Open(g.spoolRoot())
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (g *sharedVolumeWriteGateway) createIntentPath(key string) string {
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(g.spoolRoot(), "creates", hex.EncodeToString(sum[:])+".json")
}

func (g *sharedVolumeWriteGateway) loadCreateIntent(key string) (sharedVolumeGatewayCreateIntent, error) {
	var intent sharedVolumeGatewayCreateIntent
	b, err := os.ReadFile(g.createIntentPath(key))
	if err != nil {
		return intent, err
	}
	if err := json.Unmarshal(b, &intent); err != nil {
		return intent, err
	}
	if intent.Key != key || intent.OperationKey == "" || intent.Phase == "" {
		return intent, fmt.Errorf("invalid virtual multipart create intent")
	}
	return intent, nil
}

func (g *sharedVolumeWriteGateway) saveCreateIntent(intent sharedVolumeGatewayCreateIntent) error {
	if intent.Key == "" || intent.OperationKey == "" || intent.Phase == "" {
		return fmt.Errorf("invalid virtual multipart create intent")
	}
	return fsyncGatewayJSON(g.createIntentPath(intent.Key), intent)
}

// definitiveGatewayReservationRejection identifies a CP response that proves
// this caller never acquired the requested local-only reservation. A transport
// error or an unrecognised 5xx remains intentionally replayable: CP may have
// accepted the exact nonce before its response was lost.
func definitiveGatewayReservationRejection(err error) bool {
	if err == nil {
		return false
	}
	message := err.Error()
	if strings.Contains(message, "status=4") || strings.Contains(message, "status=507") {
		return true
	}
	for _, code := range []string{
		"shared_volume_emergency_write_lock",
		"shared_volume_rw_mount_disabled",
		"shared_volume_volume_quota",
		"shared_volume_aggregate_quota",
		"shared_volume_object_limit",
	} {
		if strings.Contains(message, code) {
			return true
		}
	}
	return false
}

// removeRejectedReservePendingPart removes only a root-only spool file that is
// under this attachment's quota image. The WAL record is fsync'd without the
// candidate first; a later terminal abort removes the whole upload directory
// if this best-effort unlink is interrupted after that durable transition.
func (g *sharedVolumeWriteGateway) removeRejectedReservePendingPart(upload *sharedVolumeGatewayUpload, number int, pending sharedVolumeGatewayPart) error {
	if upload == nil {
		return fmt.Errorf("nil virtual upload")
	}
	delete(upload.ReservePendingParts, number)
	if err := g.saveUpload(*upload); err != nil {
		return err
	}
	if pending.SpoolPath == "" {
		return nil
	}
	root, err := filepath.Abs(g.spoolRoot())
	if err != nil {
		return err
	}
	target, err := filepath.Abs(pending.SpoolPath)
	if err != nil {
		return err
	}
	relative, err := filepath.Rel(root, target)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return fmt.Errorf("rejected multipart part spool escapes attachment quota image")
	}
	if err := os.Remove(target); err != nil && !os.IsNotExist(err) {
		return err
	}
	dir, err := os.Open(filepath.Dir(target))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (g *sharedVolumeWriteGateway) writeVirtualCreateResponse(w http.ResponseWriter, key, uploadID string) {
	w.Header().Set("Content-Type", "application/xml")
	_ = xml.NewEncoder(w).Encode(struct {
		XMLName  xml.Name `xml:"InitiateMultipartUploadResult"`
		Bucket   string   `xml:"Bucket"`
		Key      string   `xml:"Key"`
		UploadID string   `xml:"UploadId"`
	}{Bucket: g.config.Bucket, Key: key, UploadID: uploadID})
}

func randomGatewayOperationKey() (string, error) { return randomGatewayCredential(24) }

func sharedVolumeWriteGatewayFingerprint(c sharedVolumeConfig) (string, error) {
	storage, err := sharedVolumeConfigFingerprint(c)
	if err != nil {
		return "", err
	}
	// Include protocol and the non-secret resource controls. A host rolling
	// back to a direct-S3-only binary necessarily retracts this exact value.
	material := fmt.Sprintf("sv-write-gateway-v=%d|storage=%s|loopback=1|virtual-multipart=1|vfs=off|upload-cutoff=0|transfers=1|upload-concurrency=1|attachment-spool=%d|part-max=%d|host-spool=%d|host-uploads=%d", sharedVolumeWriteGatewayVersion, storage, sharedVolumeGatewaySpoolMaxBytes, sharedVolumeGatewayPartMaxBytes, sharedVolumeGatewayHostSpoolMaxBytes, sharedVolumeGatewayHostMaxActiveUploads)
	sum := sha256.Sum256([]byte(material))
	return hex.EncodeToString(sum[:]), nil
}

func validSharedVolumeWriteGatewayFingerprint(value string) bool {
	return validSharedVolumeNamespaceFingerprint(value)
}

// requireSharedVolumeWriteGatewayRuntime binds attach-time admission to the
// exact conditions advertised on the last heartbeat. A stale command cannot
// turn a root downgrade, disabled explicit opt-in, changed storage config, or
// changed resource limits into a direct-S3 write path.
func requireSharedVolumeWriteGatewayRuntime(c sharedVolumeConfig, expectedFingerprint string) error {
	if os.Geteuid() != 0 || os.Getenv("PT_SHARED_VOLUME_WRITE_GATEWAY_ADVERTISE_V1") != "1" {
		return fmt.Errorf("shared-volume RW gateway v1 is not explicitly enabled on this host")
	}
	version, storageFingerprint := sharedVolumeCapabilityForBeat()
	if version != sharedVolumeHostWireVersion || storageFingerprint == "" {
		return fmt.Errorf("shared-volume host runtime is no longer eligible")
	}
	live, err := sharedVolumeConfigFromEnv()
	if err != nil {
		return fmt.Errorf("read live shared-volume gateway config: %w", err)
	}
	liveStorage, err := sharedVolumeConfigFingerprint(live)
	if err != nil || liveStorage != storageFingerprint {
		return fmt.Errorf("shared-volume storage fingerprint changed since capability advertisement")
	}
	requestedStorage, err := sharedVolumeConfigFingerprint(c)
	if err != nil || requestedStorage != liveStorage {
		return fmt.Errorf("shared-volume attachment storage config is stale")
	}
	fingerprint, err := sharedVolumeWriteGatewayFingerprint(live)
	if err != nil || fingerprint != expectedFingerprint {
		return fmt.Errorf("shared-volume RW gateway fingerprint changed since capability admission")
	}
	return nil
}

func sharedVolumeGatewayStatePath(attachmentID string) string {
	return path.Join(sharedVolumeAttachmentDir(attachmentID), "write-gateway.json")
}

func randomGatewayCredential(bytes int) (string, error) {
	b := make([]byte, bytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func newSharedVolumeWriteGateway(ctx context.Context, c sharedVolumeConfig, attach sharedVolumeGatewayAttachment, session sharedVolumeWriteGatewaySession) (*sharedVolumeWriteGateway, error) {
	if err := validateSharedVolumeGatewayAttachment(attach); err != nil {
		return nil, err
	}
	if !validSharedVolumeWriteGatewayFingerprint(session.CapabilityFingerprint) {
		return nil, fmt.Errorf("shared-volume RW gateway session is incomplete")
	}
	fingerprint, err := sharedVolumeWriteGatewayFingerprint(c)
	if err != nil || fingerprint != session.CapabilityFingerprint {
		return nil, fmt.Errorf("shared-volume RW gateway fingerprint does not match this host")
	}
	if err := requireSharedVolumeWriteGatewayRuntime(c, session.CapabilityFingerprint); err != nil {
		return nil, err
	}
	open := map[string]any{
		"organizationId": attach.OrgID, "volumeId": attach.VolumeID, "attachmentId": attach.AttachmentID,
		"sandboxId": attach.SandboxID, "subpath": attach.Subpath, "capabilityFingerprint": session.CapabilityFingerprint,
	}
	var opened sharedVolumeGatewayOpenResponse
	if err := postJSON(fmt.Sprintf("/internal/hosts/%s/shared-volume-rw/open", hostID), open, &opened); err != nil {
		return nil, fmt.Errorf("open shared-volume RW capability: %w", err)
	}
	if opened.CapabilityID == "" || opened.Generation == "" || opened.CapabilityFingerprint != session.CapabilityFingerprint {
		return nil, fmt.Errorf("control plane returned an invalid shared-volume RW capability")
	}
	access, err := randomGatewayCredential(16)
	if err != nil {
		return nil, fmt.Errorf("generate gateway access key: %w", err)
	}
	secret, err := randomGatewayCredential(32)
	if err != nil {
		return nil, fmt.Errorf("generate gateway secret: %w", err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("bind loopback shared-volume gateway: %w", err)
	}
	g := &sharedVolumeWriteGateway{
		state: sharedVolumeWriteGatewayState{
			SessionID: opened.CapabilityID, CapabilityID: opened.CapabilityID, Generation: opened.Generation,
			CapabilityFingerprint: session.CapabilityFingerprint, AccessKey: access, SecretKey: secret,
			Address: listener.Addr().String(),
			// Persist the canonical quota-image location before the first state
			// write. During crash remount the image is not mounted yet, but losing
			// this identity in that interval would make a valid v1 WAL look legacy
			// on the next boot and could drain unresolved reservations.
			SpoolDir: sharedVolumeGatewaySpoolDir(attach.AttachmentID),
		},
		config: c, attach: attach, listener: listener,
		client: &http.Client{Timeout: 2 * time.Minute, Transport: &http.Transport{Proxy: nil, DisableCompression: true, MaxIdleConnsPerHost: 2}}, inflight: make(chan struct{}, 2),
	}
	g.server = &http.Server{Handler: http.HandlerFunc(g.serveHTTP), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 32 << 10}
	// The spool itself becomes reachable only after startSharedVolumeFuse mounts
	// the attachment quota image. Recovery must run after that mount; keeping
	// its canonical path in state from construction makes every crash interval
	// distinguishable from legacy RW metadata.
	go func() { _ = g.server.Serve(listener) }()
	return g, nil
}

func validateSharedVolumeGatewayAttachment(a sharedVolumeGatewayAttachment) error {
	for label, value := range map[string]string{"organization_id": a.OrgID, "volume_id": a.VolumeID, "attachment_id": a.AttachmentID, "sandbox_id": a.SandboxID} {
		if err := validateSharedID(label, value); err != nil {
			return err
		}
	}
	return nil
}

func (g *sharedVolumeWriteGateway) persist() error {
	if g == nil {
		return fmt.Errorf("nil shared-volume RW gateway")
	}
	b, err := json.Marshal(g.state)
	if err != nil {
		return err
	}
	p := sharedVolumeGatewayStatePath(g.attach.AttachmentID)
	tmp := p + ".new"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(b); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		return err
	}
	dir, err := os.Open(path.Dir(p))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func readSharedVolumeWriteGatewayState(attachmentID string) (sharedVolumeWriteGatewayState, error) {
	b, err := os.ReadFile(sharedVolumeGatewayStatePath(attachmentID))
	if err != nil {
		return sharedVolumeWriteGatewayState{}, err
	}
	var state sharedVolumeWriteGatewayState
	if err := json.Unmarshal(b, &state); err != nil {
		return state, err
	}
	if state.SessionID == "" || state.CapabilityID == "" || state.Generation == "" || state.AccessKey == "" || state.SecretKey == "" || !validSharedVolumeWriteGatewayFingerprint(state.CapabilityFingerprint) {
		return state, fmt.Errorf("invalid persisted shared-volume RW gateway state")
	}
	return state, nil
}

func (g *sharedVolumeWriteGateway) close(ctx context.Context) error {
	if g == nil {
		return nil
	}
	body := g.identityBody("")
	body["capabilityId"] = g.state.CapabilityID
	var outstanding struct {
		Operations []struct {
			OperationID string `json:"operationId"`
		} `json:"operations"`
	}
	if err := postJSON(fmt.Sprintf("/internal/hosts/%s/shared-volume-rw/recover", hostID), body, &outstanding); err != nil {
		return fmt.Errorf("recover shared-volume RW reservations before close: %w", err)
	}
	if len(outstanding.Operations) != 0 {
		return fmt.Errorf("cannot close shared-volume RW capability with %d unresolved operation(s)", len(outstanding.Operations))
	}
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return nil
	}
	g.mu.Unlock()
	if g.server != nil {
		_ = g.server.Shutdown(ctx)
	}
	if g.client != nil {
		g.client.CloseIdleConnections()
	}
	if err := postJSON(fmt.Sprintf("/internal/hosts/%s/shared-volume-rw/close", hostID), body, nil); err != nil {
		return fmt.Errorf("close shared-volume RW capability: %w", err)
	}
	g.mu.Lock()
	g.closed = true
	g.mu.Unlock()
	return nil
}

func (g *sharedVolumeWriteGateway) activate() error {
	if g == nil {
		return fmt.Errorf("nil shared-volume write gateway")
	}
	body := g.identityBody("")
	body["capabilityId"] = g.state.CapabilityID
	var response struct {
		Activated bool `json:"activated"`
	}
	if err := postJSON(fmt.Sprintf("/internal/hosts/%s/shared-volume-rw/activate", hostID), body, &response); err != nil {
		return err
	}
	if !response.Activated {
		return fmt.Errorf("control plane did not activate shared-volume write gateway")
	}
	return nil
}

// stopLocal retires only this process's loopback listener.  A crash-remount of
// a valid v1 attachment must keep the CP capability generation open so its
// durable spool can be recovered by the replacement gateway; using close here
// would fence that same generation before recovery could prove it clean.
func (g *sharedVolumeWriteGateway) stopLocal(ctx context.Context) error {
	if g == nil {
		return nil
	}
	if g.server != nil {
		if err := g.server.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("stop local shared-volume RW gateway: %w", err)
		}
	}
	if g.client != nil {
		g.client.CloseIdleConnections()
	}
	return nil
}

func (g *sharedVolumeWriteGateway) identityBody(operationKey string) map[string]any {
	b := map[string]any{"hostId": hostID, "organizationId": g.attach.OrgID, "volumeId": g.attach.VolumeID, "attachmentId": g.attach.AttachmentID, "sandboxId": g.attach.SandboxID, "subpath": g.attach.Subpath, "capabilityGeneration": g.state.Generation, "sessionId": g.state.SessionID}
	if operationKey != "" {
		// CP deliberately keys durable replay by spoolId, not by an inferred
		// request hash. hostRequestId is a separate opaque correlation value;
		// v1 uses the same root-only nonce for the single persisted attempt.
		b["spoolId"] = operationKey
		b["hostRequestId"] = operationKey
	}
	return b
}

func (g *sharedVolumeWriteGateway) reserve(ctx context.Context, op sharedVolumeGatewayOperation) (sharedVolumeGatewayReserveResponse, error) {
	b := g.identityBody(op.OperationKey)
	b["capabilityId"] = g.state.CapabilityID
	b["kind"] = op.Kind
	b["objectKey"] = op.Key
	b["requestedBytes"] = op.Bytes
	b["requestedObjectDelta"] = op.ObjectDelta
	if op.Kind == "multipart_create" {
		b["existingBytes"] = op.ExistingBytes
		b["existingObject"] = op.ExistingObject
	}
	if op.SourceKey != "" {
		b["sourceKey"] = op.SourceKey
	}
	if op.UploadID != "" {
		b["virtualUploadId"] = op.UploadID
	}
	if op.UploadKey != "" {
		b["uploadKey"] = op.UploadKey
	}
	if op.PartNumber > 0 {
		b["partNumber"] = op.PartNumber
	}
	if len(op.CompletionParts) > 0 {
		b["completionParts"] = op.CompletionParts
	}
	var response sharedVolumeGatewayReserveResponse
	if err := postJSON(fmt.Sprintf("/internal/hosts/%s/shared-volume-rw/reserve", hostID), b, &response); err != nil {
		return response, err
	}
	// A WAL replay may reach CP after the original commit response was lost.
	// `committed` is therefore valid only for the local-only virtual create and
	// part operations; provider mutations must still be explicitly marked
	// provider-inflight before they can be committed.
	localReplay := (op.Kind == "multipart_create" || op.Kind == "multipart_upload_part") && response.State == "committed"
	if response.OperationID == "" || (response.State != "reserved" && !localReplay) || (op.Kind != "delete" && response.ReservationID == "") {
		return response, fmt.Errorf("control plane returned invalid reservation")
	}
	return response, nil
}

func (g *sharedVolumeWriteGateway) markProviderInflight(op sharedVolumeGatewayOperation, reservation sharedVolumeGatewayReserveResponse) error {
	b := g.identityBody(op.OperationKey)
	b["capabilityId"] = g.state.CapabilityID
	b["kind"] = op.Kind
	b["objectKey"] = op.Key
	b["requestedBytes"] = op.Bytes
	b["requestedObjectDelta"] = op.ObjectDelta
	if op.Kind == "multipart_create" {
		b["existingBytes"] = op.ExistingBytes
		b["existingObject"] = op.ExistingObject
	}
	b["operationId"] = reservation.OperationID
	if reservation.ReservationID != "" {
		b["reservationId"] = reservation.ReservationID
	}
	if op.SourceKey != "" {
		b["sourceKey"] = op.SourceKey
	}
	if op.UploadID != "" {
		b["virtualUploadId"] = op.UploadID
	}
	if op.UploadKey != "" {
		b["uploadKey"] = op.UploadKey
	}
	if op.PartNumber > 0 {
		b["partNumber"] = op.PartNumber
	}
	if len(op.CompletionParts) > 0 {
		b["completionParts"] = op.CompletionParts
	}
	b["providerInflight"] = true
	var response sharedVolumeGatewayReserveResponse
	if err := postJSON(fmt.Sprintf("/internal/hosts/%s/shared-volume-rw/reserve", hostID), b, &response); err != nil {
		return err
	}
	if response.OperationID != reservation.OperationID || (reservation.ReservationID != "" && response.ReservationID != reservation.ReservationID) || response.State != "provider_inflight" {
		return fmt.Errorf("control plane did not confirm provider-inflight reservation")
	}
	return nil
}

func (g *sharedVolumeWriteGateway) commit(op sharedVolumeGatewayOperation, reservation sharedVolumeGatewayReserveResponse, bytes int64, objects int, providerRequestID string) error {
	b := g.identityBody(op.OperationKey)
	b["capabilityId"] = g.state.CapabilityID
	b["operationId"] = reservation.OperationID
	if reservation.ReservationID != "" {
		b["reservationId"] = reservation.ReservationID
	}
	b["actualBytesDelta"] = bytes
	b["actualObjectDelta"] = objects
	b["providerEvidence"] = true
	if providerRequestID != "" {
		b["providerRequestId"] = providerRequestID
	}
	if op.UploadID != "" {
		b["virtualUploadId"] = op.UploadID
	}
	if op.UploadKey != "" {
		b["uploadKey"] = op.UploadKey
	}
	if op.PartNumber > 0 {
		b["partNumber"] = op.PartNumber
	}
	return postJSON(fmt.Sprintf("/internal/hosts/%s/shared-volume-rw/commit", hostID), b, nil)
}

func (g *sharedVolumeWriteGateway) abort(op sharedVolumeGatewayOperation, reservation sharedVolumeGatewayReserveResponse, ambiguous, providerNotApplied bool) {
	b := g.identityBody(op.OperationKey)
	b["capabilityId"] = g.state.CapabilityID
	b["operationId"] = reservation.OperationID
	if reservation.ReservationID != "" {
		b["reservationId"] = reservation.ReservationID
	}
	b["ambiguous"] = ambiguous
	b["providerNotApplied"] = providerNotApplied
	// A transport failure after S3 accepted a mutation is deliberately retained:
	// CP recovery/reconciliation, not this best-effort request, resolves it.
	_ = postJSON(fmt.Sprintf("/internal/hosts/%s/shared-volume-rw/abort", hostID), b, nil)
}

func (g *sharedVolumeWriteGateway) serveHTTP(w http.ResponseWriter, r *http.Request) {
	metricWriter := &sharedVolumeGatewayMetricResponseWriter{ResponseWriter: w}
	started := time.Now()
	defer func() {
		status := metricWriter.status
		if status == 0 {
			status = http.StatusOK
		}
		recordSharedVolumeGatewayRequest(isGatewayMutation(r), status, time.Since(started))
	}()
	w = metricWriter
	if g.inflight == nil {
		g.inflight = make(chan struct{}, 2)
	}
	select {
	case g.inflight <- struct{}{}:
		defer func() { <-g.inflight }()
	default:
		s3GatewayError(w, http.StatusServiceUnavailable, "SlowDown", "gateway is busy")
		return
	}
	if r.URL.IsAbs() || r.Host != g.state.Address || r.RemoteAddr == "" {
		s3GatewayError(w, http.StatusForbidden, "AccessDenied", "loopback connection required")
		return
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() {
		s3GatewayError(w, http.StatusForbidden, "AccessDenied", "loopback connection required")
		return
	}
	if err := g.verifySigV4(r); err != nil {
		s3GatewayError(w, http.StatusForbidden, "SignatureDoesNotMatch", "invalid gateway signature")
		return
	}
	if hasAmbiguousGatewayQuery(r.URL) {
		s3GatewayError(w, http.StatusBadRequest, "InvalidRequest", "ambiguous S3 query")
		return
	}
	bucket, key, err := g.requestTarget(r)
	if err != nil || bucket != g.config.Bucket || (!g.keyAllowed(key) && !g.allowedListRequest(r, key)) {
		s3GatewayError(w, http.StatusForbidden, "AccessDenied", "outside attachment namespace")
		return
	}
	if r.ContentLength > sharedVolumeCacheQuotaBytes {
		s3GatewayError(w, http.StatusInsufficientStorage, "QuotaExceeded", "shared volume quota exceeded")
		return
	}
	if isGatewayMutation(r) {
		// v1 intentionally allows one provider commit at a time per attachment.
		// This also prevents replacement-part races from making local durable
		// state disagree with the reservation stream.
		g.mutationMu.Lock()
		defer g.mutationMu.Unlock()
		// A virtual multipart upload is the sole write protocol.  In
		// particular, do not fall through to forward() for PutObject: normal
		// rclone PUTs have no stable logical-operation identity.
		q := r.URL.Query()
		switch {
		case r.Method == http.MethodPost && q.Has("uploads"):
			g.createVirtualMultipart(w, r, key)
		case r.Method == http.MethodPut && q.Get("uploadId") != "" && q.Get("partNumber") != "":
			g.spoolVirtualMultipartPart(w, r, key, q.Get("uploadId"), q.Get("partNumber"))
		case r.Method == http.MethodPost && q.Get("uploadId") != "":
			g.completeVirtualMultipart(w, r, key, q.Get("uploadId"))
		case r.Method == http.MethodDelete && q.Get("uploadId") != "":
			g.abortVirtualMultipart(w, r, key, q.Get("uploadId"))
		case r.Method == http.MethodPut && r.Header.Get("X-Amz-Copy-Source") != "":
			g.copyVirtualObject(w, r, key)
		case r.Method == http.MethodDelete:
			g.deleteVirtualObject(w, r, key)
		case r.Method == http.MethodPut:
			s3GatewayError(w, http.StatusBadRequest, "InvalidRequest", "PutObject is disabled; virtual multipart is required")
		default:
			s3GatewayError(w, http.StatusBadRequest, "InvalidRequest", "unsupported write operation")
		}
		return
	}
	response, err := g.forward(r, bucket)
	if err != nil {
		s3GatewayError(w, http.StatusBadGateway, "SlowDown", "storage provider unavailable")
		return
	}
	defer response.Body.Close()
	copyGatewayResponse(w, response)
}

func hasAmbiguousGatewayQuery(u *url.URL) bool {
	q := u.Query()
	for _, key := range []string{"uploadId", "partNumber", "uploads", "prefix", "delimiter", "max-keys", "x-id"} {
		if len(q[key]) > 1 {
			return true
		}
	}
	return false
}

func isGatewayMutation(r *http.Request) bool {
	if r.Method == http.MethodPut || r.Method == http.MethodDelete {
		return true
	}
	if r.Method == http.MethodPost {
		return true
	}
	return false
}

// createVirtualMultipart reserves no object bytes, but it obtains a
// CP-issued UploadId and fsyncs the binding before acknowledging it to rclone.
// The provider is deliberately not contacted at CreateMultipartUpload time.
func (g *sharedVolumeWriteGateway) createVirtualMultipart(w http.ResponseWriter, r *http.Request, key string) {
	intent, err := g.loadCreateIntent(key)
	if err != nil && !os.IsNotExist(err) {
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot read virtual upload intent")
		return
	}
	newUpload := os.IsNotExist(err)
	if intent.Phase == "rejected" {
		// The previous caller received a definitive pre-provider rejection. It
		// cannot be resurrected by a later retry after quota/lock policy changes;
		// start a freshly fsync'd nonce instead.
		intent = sharedVolumeGatewayCreateIntent{}
		newUpload = true
	}
	if intent.Phase == "committed" && intent.VirtualUploadID != "" {
		upload, loadErr := g.loadUpload(intent.VirtualUploadID)
		if loadErr != nil {
			if os.IsNotExist(loadErr) {
				// CP may have a committed create whose only local upload evidence was
				// lost. Never manufacture a new write over that ambiguity.
				s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "virtual upload recovery evidence is missing")
				return
			}
			s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot read virtual upload")
			return
		}
		switch upload.Phase {
		case "open":
			// Lost CreateMultipartUpload response: replay the one durable identity.
			g.writeVirtualCreateResponse(w, key, intent.VirtualUploadID)
			return
		case "complete", "aborted":
			// The prior virtual lifecycle has reached CP resolution. Keep its upload
			// WAL as evidence, but atomically reserve a fresh host upload slot before
			// rotating the key. A terminal same-key retry is a new logical upload and
			// must not bypass the host-wide active-upload ceiling.
			intent = sharedVolumeGatewayCreateIntent{}
			newUpload = true
		default:
			// A completion/abort is still in its CP/provider transition. Do not
			// accept a same-key creator that could obscure its recovery evidence.
			s3GatewayError(w, http.StatusServiceUnavailable, "SlowDown", "prior virtual upload is awaiting recovery")
			return
		}
	}
	// A crash may leave an initiation intent before its upload WAL exists. It
	// consumes no persisted active slot yet, so reacquire one before replaying
	// CP reserve. This is also the only safe path for a terminal same-key
	// rotation whose fresh intent was fsync'd before its upload record.
	needsUploadSlot := newUpload
	if !needsUploadSlot && intent.Phase != "committed" {
		if intent.VirtualUploadID == "" {
			needsUploadSlot = true
		} else if _, loadErr := g.loadUpload(intent.VirtualUploadID); os.IsNotExist(loadErr) {
			needsUploadSlot = true
		} else if loadErr != nil {
			s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot read virtual upload")
			return
		}
	}
	var uploadBudget *sharedVolumeGatewayBudgetReservation
	if needsUploadSlot {
		var budgetErr error
		uploadBudget, budgetErr = g.reserveHostGatewayBudget(0, true)
		if budgetErr != nil {
			s3GatewayError(w, http.StatusInsufficientStorage, "QuotaExceeded", budgetErr.Error())
			return
		}
		// The only paths below which release this reservation are a failed create
		// or a successful durable upload WAL. CP/provider I/O runs unlocked.
		defer uploadBudget.release()
	}
	if intent.Phase == "" {
		opKey, keyErr := randomGatewayOperationKey()
		if keyErr != nil {
			s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot create operation")
			return
		}
		oldBytes, exists, headErr := g.remoteObjectSize(r.Context(), g.config.Bucket, key)
		if headErr != nil {
			s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "cannot inspect multipart target")
			return
		}
		intent = sharedVolumeGatewayCreateIntent{Key: key, OperationKey: opKey, ExistingBytes: oldBytes, ExistingObject: exists, Phase: "intent", Metadata: gatewayObjectMetadata(r.Header)}
		if err := g.saveCreateIntent(intent); err != nil {
			s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist virtual upload intent")
			return
		}
	}
	op := sharedVolumeGatewayOperation{OperationKey: intent.OperationKey, Kind: "multipart_create", Key: key, ExistingBytes: intent.ExistingBytes, ExistingObject: intent.ExistingObject}
	if !intent.ExistingObject {
		op.ObjectDelta = 1
	}
	reservation, err := g.reserve(r.Context(), op)
	if err != nil {
		if definitiveGatewayReservationRejection(err) {
			intent.Phase = "rejected"
			if persistErr := g.saveCreateIntent(intent); persistErr != nil {
				s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist rejected virtual upload intent")
				return
			}
		}
		g.writeGatewayQuotaError(w, err)
		return
	}
	if reservation.VirtualUploadID == "" {
		g.abort(op, reservation, false, true)
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "control plane did not issue virtual upload identity")
		return
	}
	if !validSharedVolumeGatewayLocalID(reservation.VirtualUploadID) {
		g.abort(op, reservation, false, true)
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "control plane issued invalid virtual upload identity")
		return
	}
	if intent.VirtualUploadID != "" && intent.VirtualUploadID != reservation.VirtualUploadID {
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "virtual upload identity changed during replay")
		return
	}
	intent.OperationID, intent.ReservationID, intent.VirtualUploadID = reservation.OperationID, reservation.ReservationID, reservation.VirtualUploadID
	intent.Phase = "reserved"
	if err := g.saveCreateIntent(intent); err != nil {
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist virtual upload reservation")
		return
	}
	if _, loadErr := g.loadUpload(intent.VirtualUploadID); os.IsNotExist(loadErr) {
		u := sharedVolumeGatewayUpload{ID: intent.VirtualUploadID, Key: key, CreateOperationKey: intent.OperationKey, CreateOperationID: intent.OperationID, CreateReservationID: intent.ReservationID, Phase: "open", Parts: map[int]sharedVolumeGatewayPart{}, PendingParts: map[int]sharedVolumeGatewayPart{}, ReservePendingParts: map[int]sharedVolumeGatewayPart{}, Metadata: intent.Metadata}
		if err := g.saveUpload(u); err != nil {
			s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist virtual upload")
			return
		}
		// The upload WAL is now durable and visible to host usage scans, so the
		// transient slot can be released before the potentially slow CP commit.
		uploadBudget.release()
	} else if loadErr != nil {
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot read virtual upload")
		return
	}
	// The response is replayable only after the CP confirms the create. If that
	// response is lost, rclone retries this same key and we repeat the idempotent
	// commit using the WAL nonce rather than manufacturing a second upload.
	if err := g.commit(op, reservation, 0, 0, "virtual-multipart-create"); err != nil {
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "upload created; accounting confirmation pending")
		return
	}
	intent.Phase = "committed"
	if err := g.saveCreateIntent(intent); err != nil {
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist virtual upload response")
		return
	}
	g.writeVirtualCreateResponse(w, key, intent.VirtualUploadID)
}

func (g *sharedVolumeWriteGateway) spoolVirtualMultipartPart(w http.ResponseWriter, r *http.Request, key, uploadID, rawPart string) {
	part, err := strconv.Atoi(rawPart)
	if err != nil || part < 1 || part > 10000 {
		s3GatewayError(w, http.StatusBadRequest, "InvalidPart", "invalid part number")
		return
	}
	if r.ContentLength < 0 || r.ContentLength > sharedVolumeGatewayPartMaxBytes {
		s3GatewayError(w, http.StatusRequestEntityTooLarge, "EntityTooLarge", "part length is required and bounded")
		return
	}
	u, err := g.loadUpload(uploadID)
	if err != nil || u.Key != key || u.Phase != "open" {
		s3GatewayError(w, http.StatusNotFound, "NoSuchUpload", "unknown virtual upload")
		return
	}
	budget, budgetErr := g.reserveHostGatewayBudget(r.ContentLength, false)
	if budgetErr != nil {
		s3GatewayError(w, http.StatusInsufficientStorage, "QuotaExceeded", budgetErr.Error())
		return
	}
	// Keep the pending bytes across the (potentially very slow) body read and
	// fsync, without keeping the host-wide mutex. Once the rename is durable a
	// later admission scan accounts for the file itself.
	defer budget.release()
	opKey, err := randomGatewayOperationKey()
	if err != nil {
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot create operation")
		return
	}
	spoolPath, hash, err := g.spoolPart(uploadID, part, opKey, r.Body, r.ContentLength)
	if err != nil {
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot durably spool part")
		return
	}
	budget.release()
	if old, ok := u.Parts[part]; ok && old.Bytes == r.ContentLength && old.SHA256 == hash {
		// Rclone's retry has no external request ID. The durable upload+part
		// identity plus byte hash makes an identical retry idempotent; a changed
		// body is intentionally a replacement part with a new reservation.
		_ = os.Remove(spoolPath)
		w.Header().Set("ETag", old.ETag)
		w.WriteHeader(http.StatusOK)
		return
	}
	if pending, ok := u.PendingParts[part]; ok {
		// A previous candidate has reached CP reservation but its commit response
		// may have been lost. It must be resolved before accepting a different
		// replacement; otherwise the old part could be released twice.
		_ = os.Remove(spoolPath)
		if pending.Bytes != r.ContentLength || pending.SHA256 != hash {
			s3GatewayError(w, http.StatusServiceUnavailable, "SlowDown", "prior multipart part revision is awaiting recovery")
			return
		}
		op := sharedVolumeGatewayOperation{OperationKey: pending.OperationKey, Kind: "multipart_upload_part", Key: key, UploadID: uploadID, PartNumber: part, Bytes: pending.Bytes}
		reservation := sharedVolumeGatewayReserveResponse{OperationID: pending.OperationID, ReservationID: pending.ReservationID, State: "reserved"}
		if err := g.commit(op, reservation, 0, 0, "durable-spool"); err != nil {
			s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "part accepted; accounting confirmation pending")
			return
		}
		if err := g.promotePendingPart(&u, part); err != nil {
			s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist completed multipart part")
			return
		}
		w.Header().Set("ETag", pending.ETag)
		w.WriteHeader(http.StatusOK)
		return
	}
	if pending, ok := u.ReservePendingParts[part]; ok {
		// A reserve intent is already durable. Its operation nonce must be
		// recovered rather than replaced, even when the rclone retry body differs.
		_ = os.Remove(spoolPath)
		if pending.Bytes != r.ContentLength || pending.SHA256 != hash {
			s3GatewayError(w, http.StatusServiceUnavailable, "SlowDown", "prior multipart part reservation is awaiting recovery")
			return
		}
		s3GatewayError(w, http.StatusServiceUnavailable, "SlowDown", "multipart part reservation is awaiting recovery")
		return
	}
	op := sharedVolumeGatewayOperation{OperationKey: opKey, Kind: "multipart_upload_part", Key: key, UploadID: uploadID, PartNumber: part, Bytes: r.ContentLength}
	etag := "\"" + hash + "\""
	if u.ReservePendingParts == nil {
		u.ReservePendingParts = map[int]sharedVolumeGatewayPart{}
	}
	u.ReservePendingParts[part] = sharedVolumeGatewayPart{Number: part, Bytes: r.ContentLength, SHA256: hash, ETag: etag, OperationKey: opKey, SpoolPath: spoolPath}
	if err := g.saveUpload(u); err != nil {
		_ = os.Remove(spoolPath)
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist virtual part reservation intent")
		return
	}
	reservation, err := g.reserve(r.Context(), op)
	if err != nil {
		g.writeGatewayQuotaError(w, err)
		return
	}
	if u.PendingParts == nil {
		u.PendingParts = map[int]sharedVolumeGatewayPart{}
	}
	pending := u.ReservePendingParts[part]
	pending.OperationID, pending.ReservationID = reservation.OperationID, reservation.ReservationID
	u.PendingParts[part] = pending
	delete(u.ReservePendingParts, part)
	if err := g.saveUpload(u); err != nil {
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist virtual part")
		return
	}
	// Parts reserve capacity centrally but do not alter logical usage until
	// CompleteMultipartUpload succeeds at the provider. CP atomically promotes
	// this candidate and releases the old reservation on this commit.
	if err := g.commit(op, reservation, 0, 0, "durable-spool"); err != nil {
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "part accepted; accounting confirmation pending")
		return
	}
	if err := g.promotePendingPart(&u, part); err != nil {
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist completed multipart part")
		return
	}
	w.Header().Set("ETag", etag)
	w.WriteHeader(http.StatusOK)
}

// promotePendingPart makes the CP-confirmed candidate locally current. The
// old spool remains until this new state has been fsync'd, so a crash cannot
// leave CP pointing at a part whose only bytes were deleted early.
func (g *sharedVolumeWriteGateway) promotePendingPart(upload *sharedVolumeGatewayUpload, partNumber int) error {
	if upload == nil {
		return fmt.Errorf("nil virtual upload")
	}
	pending, ok := upload.PendingParts[partNumber]
	if !ok {
		return fmt.Errorf("missing pending multipart part")
	}
	previous := upload.Parts[partNumber]
	upload.Parts[partNumber] = pending
	delete(upload.PendingParts, partNumber)
	if err := g.saveUpload(*upload); err != nil {
		// Keep the in-memory state conservative for the request; disk recovery
		// still contains the candidate and can retry CP's idempotent commit.
		upload.PendingParts[partNumber] = pending
		upload.Parts[partNumber] = previous
		return err
	}
	if previous.SpoolPath != "" && previous.SpoolPath != pending.SpoolPath {
		_ = os.Remove(previous.SpoolPath)
	}
	return nil
}

func (g *sharedVolumeWriteGateway) spoolPart(uploadID string, part int, revision string, body io.Reader, want int64) (string, string, error) {
	dst := filepath.Join(g.spoolRoot(), uploadID, fmt.Sprintf("%05d-%s.part", part, revision))
	dir := filepath.Dir(dst)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", "", err
	}
	tmp := dst + ".new"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return "", "", err
	}
	h := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(f, h), io.LimitReader(body, want+1))
	if copyErr == nil && n != want {
		copyErr = fmt.Errorf("short multipart part")
	}
	if copyErr == nil && n > want {
		copyErr = fmt.Errorf("multipart part exceeds content length")
	}
	if copyErr == nil {
		copyErr = f.Sync()
	}
	if closeErr := f.Close(); copyErr == nil {
		copyErr = closeErr
	}
	if copyErr != nil {
		_ = os.Remove(tmp)
		return "", "", copyErr
	}
	if err := os.Rename(tmp, dst); err != nil {
		return "", "", err
	}
	d, err := os.Open(dir)
	if err != nil {
		return "", "", err
	}
	defer d.Close()
	if err := d.Sync(); err != nil {
		return "", "", err
	}
	return dst, hex.EncodeToString(h.Sum(nil)), nil
}

func (g *sharedVolumeWriteGateway) spoolBytes() int64 {
	var total int64
	_ = filepath.WalkDir(g.spoolRoot(), func(_ string, entry os.DirEntry, err error) error {
		if err == nil && !entry.IsDir() {
			if info, statErr := entry.Info(); statErr == nil {
				total += info.Size()
			}
		}
		return nil
	})
	return total
}

// hostGatewaySpoolUsage scans only mounted attachment quota images. The
// per-attachment image is the hard disk boundary; this additional host-wide
// ceiling prevents several individually-valid writers from consuming all
// available loopback capacity at once.
func (g *sharedVolumeWriteGateway) hostGatewaySpoolUsage() (int64, int) {
	return sharedVolumeGatewayHostSpoolUsage()
}

func sharedVolumeGatewayHostSpoolUsage() (int64, int) {
	root := filepath.Join(dataRoot, "shared-volumes", "attachments")
	entries, err := os.ReadDir(root)
	if err != nil {
		return 0, 0
	}
	var bytesUsed int64
	active := 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		spool := filepath.Join(root, entry.Name(), "mount", "cache", "write-gateway-spool")
		_ = filepath.WalkDir(spool, func(filename string, d os.DirEntry, walkErr error) error {
			if walkErr != nil || d == nil || d.IsDir() {
				return nil
			}
			if info, statErr := d.Info(); statErr == nil {
				bytesUsed += info.Size()
			}
			if strings.HasSuffix(filename, ".json") && filepath.Dir(filename) == spool {
				var upload sharedVolumeGatewayUpload
				b, readErr := os.ReadFile(filename)
				decodeErr := json.Unmarshal(b, &upload)
				// An unreadable or unknown root upload WAL is conservatively live.
				// Counting it can deny new writes; skipping it could exceed the
				// host ceiling exactly when recovery evidence is damaged.
				if readErr != nil || decodeErr != nil || upload.ID == "" || (upload.Phase != "complete" && upload.Phase != "aborted") {
					active++
				}
			}
			return nil
		})
	}
	return bytesUsed, active
}

// reserveHostGatewayBudget atomically admits transient local work against the
// durable filesystem state. Call release only after the new spool file/upload
// WAL is durable (so a subsequent scan accounts for it), or on failure.
func (g *sharedVolumeWriteGateway) reserveHostGatewayBudget(bytes int64, upload bool) (*sharedVolumeGatewayBudgetReservation, error) {
	if bytes < 0 {
		return nil, fmt.Errorf("invalid negative gateway budget")
	}
	root := g.spoolRoot()
	sharedVolumeGatewayBudgetMu.Lock()
	defer sharedVolumeGatewayBudgetMu.Unlock()
	hostBytes, activeUploads := g.hostGatewaySpoolUsage()
	attachmentBytes := g.spoolBytes()
	if attachmentBytes+sharedVolumeGatewayPendingBySpoolRoot[root]+bytes > sharedVolumeGatewaySpoolMaxBytes {
		return nil, fmt.Errorf("attachment spool limit exceeded")
	}
	if hostBytes+sharedVolumeGatewayPendingSpoolBytes+bytes > sharedVolumeGatewayHostSpoolMaxBytes {
		return nil, fmt.Errorf("host spool limit exceeded")
	}
	if upload && activeUploads+sharedVolumeGatewayPendingActiveUploads >= sharedVolumeGatewayHostMaxActiveUploads {
		return nil, fmt.Errorf("host virtual multipart upload limit reached")
	}
	r := &sharedVolumeGatewayBudgetReservation{spoolRoot: root, bytes: bytes, upload: upload}
	sharedVolumeGatewayPendingSpoolBytes += bytes
	sharedVolumeGatewayPendingBySpoolRoot[root] += bytes
	if upload {
		sharedVolumeGatewayPendingActiveUploads++
	}
	return r, nil
}

type sharedVolumeGatewayCompleteXML struct {
	Parts []struct {
		PartNumber int    `xml:"PartNumber"`
		ETag       string `xml:"ETag"`
	} `xml:"Part"`
}

func (g *sharedVolumeWriteGateway) completeVirtualMultipart(w http.ResponseWriter, r *http.Request, key, uploadID string) {
	u, err := g.loadUpload(uploadID)
	if err != nil || u.Key != key {
		s3GatewayError(w, http.StatusNotFound, "NoSuchUpload", "unknown virtual upload")
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20+1))
	var completion sharedVolumeGatewayCompleteXML
	if err != nil || len(body) > 1<<20 || xml.Unmarshal(body, &completion) != nil || len(completion.Parts) == 0 {
		s3GatewayError(w, http.StatusBadRequest, "MalformedXML", "invalid multipart completion")
		return
	}
	for _, want := range completion.Parts {
		got, ok := u.Parts[want.PartNumber]
		if !ok || got.ETag != want.ETag {
			s3GatewayError(w, http.StatusBadRequest, "InvalidPart", "completion does not match durable parts")
			return
		}
	}
	if u.Phase == "complete" {
		if u.CompletionETag == "" || len(completion.Parts) != len(u.CompletionPartNumbers) {
			s3GatewayError(w, http.StatusConflict, "OperationAborted", "completed upload response evidence is unavailable")
			return
		}
		for i, part := range completion.Parts {
			if part.PartNumber != u.CompletionPartNumbers[i] {
				s3GatewayError(w, http.StatusBadRequest, "InvalidPart", "completion does not match durable manifest")
				return
			}
		}
		if err := g.removeUploadSpoolParts(uploadID); err != nil {
			s3GatewayError(w, http.StatusInsufficientStorage, "SlowDown", "completed upload spool cleanup pending")
			return
		}
		g.writeVirtualCompleteResponse(w, u.CompletionETag)
		return
	}
	if u.Phase != "open" {
		s3GatewayError(w, http.StatusConflict, "OperationAborted", "multipart completion is awaiting recovery")
		return
	}
	opKey, err := randomGatewayOperationKey()
	if err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot create operation")
		return
	}
	op := sharedVolumeGatewayOperation{OperationKey: opKey, Kind: "multipart_complete", Key: key, UploadID: uploadID}
	for _, part := range completion.Parts {
		op.CompletionParts = append(op.CompletionParts, struct {
			PartNumber int    `json:"partNumber"`
			ETag       string `json:"etag"`
		}{PartNumber: part.PartNumber, ETag: part.ETag})
	}
	u.CompleteOperationKey, u.Phase = opKey, "complete_reserve_pending"
	u.CompletionPartNumbers = u.CompletionPartNumbers[:0]
	for _, part := range completion.Parts {
		u.CompletionPartNumbers = append(u.CompletionPartNumbers, part.PartNumber)
	}
	if err := g.saveUpload(u); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist completion reservation intent")
		return
	}
	reservation, err := g.reserve(r.Context(), op)
	if err != nil {
		g.writeGatewayQuotaError(w, err)
		return
	}
	u.CompleteOperationID, u.CompleteReservationID, u.Phase = reservation.OperationID, reservation.ReservationID, "provider_mark_pending"
	if err := g.saveUpload(u); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist completion journal")
		return
	}
	if err := g.markProviderInflight(op, reservation); err != nil {
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "completion reservation transition pending")
		return
	}
	u.Phase = "provider_inflight"
	if err := g.saveUpload(u); err != nil {
		s3GatewayError(w, http.StatusInternalServerError, "InternalError", "cannot persist provider-ready completion")
		return
	}
	etag, err := g.flushVirtualMultipart(r.Context(), &u, completion)
	if err != nil {
		g.abort(op, reservation, true, false)
		s3GatewayError(w, http.StatusBadGateway, "SlowDown", "provider outcome retained for recovery")
		return
	}
	u.Phase, u.CompletionETag = "complete", etag
	if err := g.saveUpload(u); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist completion result")
		return
	}
	if err := g.commit(op, reservation, 0, 0, "multipart:"+etag); err != nil {
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "write completed; accounting retained")
		return
	}
	if err := g.removeUploadSpoolParts(uploadID); err != nil {
		s3GatewayError(w, http.StatusInsufficientStorage, "SlowDown", "completed upload spool cleanup pending")
		return
	}
	g.writeVirtualCompleteResponse(w, etag)
}

func (g *sharedVolumeWriteGateway) writeVirtualCompleteResponse(w http.ResponseWriter, etag string) {
	w.Header().Set("Content-Type", "application/xml")
	_ = xml.NewEncoder(w).Encode(struct {
		XMLName xml.Name `xml:"CompleteMultipartUploadResult"`
		ETag    string   `xml:"ETag"`
	}{ETag: etag})
}

func (g *sharedVolumeWriteGateway) abortVirtualMultipart(w http.ResponseWriter, r *http.Request, key, uploadID string) {
	u, err := g.loadUpload(uploadID)
	if err != nil || u.Key != key {
		s3GatewayError(w, http.StatusNotFound, "NoSuchUpload", "unknown virtual upload")
		return
	}
	if u.Phase != "open" {
		// A completion may already have reached staging or the final key. Abort
		// cannot release its reservation until recovery proves provider absence.
		s3GatewayError(w, http.StatusConflict, "OperationAborted", "multipart completion must be recovered before abort")
		return
	}
	opKey, err := randomGatewayOperationKey()
	if err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot create operation")
		return
	}
	op := sharedVolumeGatewayOperation{OperationKey: opKey, Kind: "multipart_abort", Key: key, UploadID: uploadID}
	u.AbortOperationKey, u.Phase = opKey, "abort_reserve_pending"
	if err := g.saveUpload(u); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist abort reservation intent")
		return
	}
	reservation, err := g.reserve(r.Context(), op)
	if err != nil {
		g.writeGatewayQuotaError(w, err)
		return
	}
	u.AbortOperationID, u.AbortReservationID, u.Phase = reservation.OperationID, reservation.ReservationID, "abort_mark_pending"
	if err := g.saveUpload(u); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist abort")
		return
	}
	if err := g.markProviderInflight(op, reservation); err != nil {
		s3GatewayError(w, 503, "ServiceUnavailable", "abort reservation transition pending")
		return
	}
	u.Phase = "aborted"
	if err := g.saveUpload(u); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist provider-ready abort")
		return
	}
	if err := g.commit(op, reservation, 0, 0, "virtual-abort"); err != nil {
		s3GatewayError(w, 503, "ServiceUnavailable", "abort accounting pending")
		return
	}
	if err := g.removeUploadSpoolParts(uploadID); err != nil {
		s3GatewayError(w, http.StatusInsufficientStorage, "SlowDown", "aborted upload spool cleanup pending")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type sharedVolumeGatewayMutation struct {
	OperationKey     string `json:"operation_key"`
	OperationID      string `json:"operation_id"`
	ReservationID    string `json:"reservation_id,omitempty"`
	Kind             string `json:"kind"`
	Key              string `json:"key"`
	SourceKey        string `json:"source_key,omitempty"`
	SourceETag       string `json:"source_etag,omitempty"`
	SourceBytes      int64  `json:"source_bytes,omitempty"`
	RequestedBytes   int64  `json:"requested_bytes,omitempty"`
	RequestedObjects int    `json:"requested_object_delta,omitempty"`
	ActualBytes      int64  `json:"actual_bytes_delta,omitempty"`
	ActualObjects    int    `json:"actual_object_delta,omitempty"`
	Phase            string `json:"phase"`
	ResponseStatus   int    `json:"response_status,omitempty"`
	ResponseBody     []byte `json:"response_body,omitempty"`
	ResponseETag     string `json:"response_etag,omitempty"`
}

func (g *sharedVolumeWriteGateway) mutationPath(operationKey string) string {
	return filepath.Join(g.spoolRoot(), "mutations", operationKey+".json")
}

func (g *sharedVolumeWriteGateway) saveMutation(m sharedVolumeGatewayMutation) error {
	return fsyncGatewayJSON(g.mutationPath(m.OperationKey), m)
}

func (g *sharedVolumeWriteGateway) loadMutation(operationKey string) (sharedVolumeGatewayMutation, error) {
	var mutation sharedVolumeGatewayMutation
	b, err := os.ReadFile(g.mutationPath(operationKey))
	if err != nil {
		return mutation, err
	}
	if err := json.Unmarshal(b, &mutation); err != nil {
		return mutation, err
	}
	if mutation.OperationKey != operationKey || mutation.Kind == "" || mutation.Key == "" || (mutation.OperationID == "" && mutation.Phase != "reserve_pending") {
		return mutation, fmt.Errorf("invalid gateway mutation WAL")
	}
	return mutation, nil
}

func (g *sharedVolumeWriteGateway) copyVirtualObject(w http.ResponseWriter, r *http.Request, key string) {
	sourceBucket, sourceKey, err := parseCopySource(r.Header.Get("X-Amz-Copy-Source"))
	if err != nil || sourceBucket != g.config.Bucket || !g.keyAllowed(sourceKey) {
		s3GatewayError(w, http.StatusForbidden, "AccessDenied", "copy source outside attachment namespace")
		return
	}
	sourceHeader, found, err := g.providerHead(r.Context(), sourceKey)
	if err != nil || !found {
		s3GatewayError(w, http.StatusNotFound, "NoSuchKey", "copy source unavailable")
		return
	}
	sourceBytes, err := strconv.ParseInt(sourceHeader.Get("Content-Length"), 10, 64)
	sourceETag := sourceHeader.Get("ETag")
	if err != nil || sourceBytes < 0 || sourceETag == "" {
		s3GatewayError(w, http.StatusBadGateway, "InvalidResponse", "copy source returned invalid size")
		return
	}
	targetBytes, targetFound, err := g.remoteObjectSize(r.Context(), g.config.Bucket, key)
	if err != nil {
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "cannot inspect copy target")
		return
	}
	growth := sourceBytes
	objects := 1
	if targetFound {
		growth = maxInt64(0, sourceBytes-targetBytes)
		objects = 0
	}
	opKey, err := randomGatewayOperationKey()
	if err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot create operation")
		return
	}
	op := sharedVolumeGatewayOperation{OperationKey: opKey, Kind: "copy", Key: key, SourceKey: sourceKey, Bytes: growth, ActualBytes: sourceBytes - targetBytes, ObjectDelta: objects}
	m := sharedVolumeGatewayMutation{OperationKey: opKey, Kind: "copy", Key: key, SourceKey: sourceKey, SourceETag: sourceETag, SourceBytes: sourceBytes, RequestedBytes: op.Bytes, RequestedObjects: op.ObjectDelta, ActualBytes: op.ActualBytes, ActualObjects: objects, Phase: "reserve_pending"}
	if err := g.saveMutation(m); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist copy reservation intent")
		return
	}
	reservation, err := g.reserve(r.Context(), op)
	if err != nil {
		g.writeGatewayQuotaError(w, err)
		return
	}
	m.OperationID, m.ReservationID, m.Phase = reservation.OperationID, reservation.ReservationID, "provider_mark_pending"
	if err := g.saveMutation(m); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist copy journal")
		return
	}
	if err := g.markProviderInflight(op, reservation); err != nil {
		s3GatewayError(w, 503, "ServiceUnavailable", "copy reservation transition pending")
		return
	}
	m.Phase = "provider_inflight"
	if err := g.saveMutation(m); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist copy provider transition")
		return
	}
	copyHeaders := gatewayProviderHeaders(gatewayObjectMetadata(sourceHeader), reservation.OperationID)
	copyHeaders["X-Amz-Copy-Source"] = encodeS3CopySource(g.config.Bucket, sourceKey)
	copyHeaders["X-Amz-Copy-Source-If-Match"] = sourceETag
	copyHeaders["X-Amz-Metadata-Directive"] = "REPLACE"
	resp, err := g.providerGatewayRequest(r.Context(), http.MethodPut, key, "", nil, 0, copyHeaders)
	if err != nil {
		g.abort(op, reservation, true, false)
		s3GatewayError(w, 502, "SlowDown", "copy outcome retained for recovery")
		return
	}
	providerBody, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()
	providerETag, xmlErr := s3MutationResultETag(providerBody)
	if readErr != nil || xmlErr != nil {
		g.abort(op, reservation, true, false)
		s3GatewayError(w, 502, "SlowDown", "copy outcome retained for recovery")
		return
	}
	m.Phase = "complete"
	m.ResponseStatus, m.ResponseBody, m.ResponseETag = resp.StatusCode, providerBody, providerETag
	if err := g.saveMutation(m); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist copy response")
		return
	}
	if err := g.commit(op, reservation, op.ActualBytes, objects, "copy:"+reservation.OperationID); err != nil {
		s3GatewayError(w, 503, "ServiceUnavailable", "copy completed; accounting retained")
		return
	}
	writeGatewayProviderResponse(w, m)
}

func (g *sharedVolumeWriteGateway) deleteVirtualObject(w http.ResponseWriter, r *http.Request, key string) {
	oldBytes, found, headErr := g.remoteObjectSize(r.Context(), g.config.Bucket, key)
	if headErr != nil {
		// Deletion is exempt from quota and emergency growth locks, not from
		// accounting truth. Sending a provider DELETE after an unavailable HEAD
		// would turn an unknown old size into an unrepairable guessed delta.
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "cannot determine delete accounting")
		return
	}
	opKey, err := randomGatewayOperationKey()
	if err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot create operation")
		return
	}
	op := sharedVolumeGatewayOperation{OperationKey: opKey, Kind: "delete", Key: key}
	actualObjects := 0
	if found {
		op.ActualBytes, actualObjects = -oldBytes, -1
	}
	// CP admits authorized deletes even while growth is locked or quota is
	// exceeded. The durable operation record prevents a lost provider response
	// from releasing a negative accounting change speculatively.
	m := sharedVolumeGatewayMutation{OperationKey: opKey, Kind: "delete", Key: key, RequestedBytes: 0, RequestedObjects: 0, ActualBytes: op.ActualBytes, ActualObjects: actualObjects, Phase: "reserve_pending"}
	if err := g.saveMutation(m); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist delete reservation intent")
		return
	}
	reservation, err := g.reserve(r.Context(), op)
	if err != nil {
		g.writeGatewayQuotaError(w, err)
		return
	}
	m.OperationID, m.ReservationID, m.Phase = reservation.OperationID, reservation.ReservationID, "provider_mark_pending"
	if err := g.saveMutation(m); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist delete journal")
		return
	}
	if err := g.markProviderInflight(op, reservation); err != nil {
		s3GatewayError(w, 503, "ServiceUnavailable", "delete reservation transition pending")
		return
	}
	m.Phase = "provider_inflight"
	if err := g.saveMutation(m); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist delete provider transition")
		return
	}
	resp, err := g.providerGatewayRequest(r.Context(), http.MethodDelete, key, "", nil, 0, nil)
	if err != nil {
		g.abort(op, reservation, true, false)
		s3GatewayError(w, 502, "SlowDown", "delete outcome retained for recovery")
		return
	}
	providerBody, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()
	if readErr != nil {
		g.abort(op, reservation, true, false)
		s3GatewayError(w, 502, "SlowDown", "delete outcome retained for recovery")
		return
	}
	m.Phase = "complete"
	m.ResponseStatus, m.ResponseBody, m.ResponseETag = resp.StatusCode, providerBody, resp.Header.Get("ETag")
	if err := g.saveMutation(m); err != nil {
		s3GatewayError(w, 500, "InternalError", "cannot persist delete response")
		return
	}
	if err := g.commit(op, reservation, op.ActualBytes, actualObjects, "delete:"+reservation.OperationID); err != nil {
		s3GatewayError(w, 503, "ServiceUnavailable", "delete completed; accounting retained")
		return
	}
	writeGatewayProviderResponse(w, m)
}

func writeGatewayProviderResponse(w http.ResponseWriter, m sharedVolumeGatewayMutation) {
	if m.ResponseETag != "" {
		w.Header().Set("ETag", m.ResponseETag)
	}
	if m.ResponseStatus == 0 {
		m.ResponseStatus = http.StatusOK
	}
	w.WriteHeader(m.ResponseStatus)
	_, _ = w.Write(m.ResponseBody)
}

func (g *sharedVolumeWriteGateway) writeGatewayQuotaError(w http.ResponseWriter, err error) {
	if strings.Contains(err.Error(), "status=4") || strings.Contains(err.Error(), "status=507") {
		s3GatewayError(w, http.StatusInsufficientStorage, "QuotaExceeded", "shared volume quota exceeded")
	} else {
		s3GatewayError(w, http.StatusServiceUnavailable, "ServiceUnavailable", "quota service unavailable")
	}
}

// flushVirtualMultipart implements rclone's multipart API virtually. The
// attachment spool is capped below S3's single-PUT ceiling, so the provider
// receives one deterministic PutObject to an operation-scoped staging key --
// never a second provider multipart lifecycle whose Create response could be
// lost without a durable identity.
func (g *sharedVolumeWriteGateway) flushVirtualMultipart(ctx context.Context, upload *sharedVolumeGatewayUpload, completion sharedVolumeGatewayCompleteXML) (string, error) {
	stagingKey := g.stagingKey(upload.CompleteOperationID)
	if upload.ProviderPhase == "provider_cleanup_pending" || upload.ProviderPhase == "provider_cleanup_complete" {
		if upload.ProviderETag == "" {
			return "", fmt.Errorf("provider cleanup state lacks durable ETag")
		}
		if upload.ProviderPhase == "provider_cleanup_pending" {
			cleanup, err := g.providerGatewayRequest(ctx, http.MethodDelete, stagingKey, "", nil, 0, nil)
			if err != nil {
				return "", err
			}
			cleanup.Body.Close()
			upload.ProviderPhase = "provider_cleanup_complete"
			if err := g.saveUpload(*upload); err != nil {
				return "", err
			}
		}
		return upload.ProviderETag, nil
	}
	if upload.ProviderPhase != "provider_staging_complete" && upload.ProviderPhase != "provider_promote_inflight" && upload.ProviderPhase != "provider_promoted" && upload.ProviderPhase != "provider_cleanup_complete" {
		stagingHead, staged, err := g.providerHead(ctx, stagingKey)
		if err != nil {
			return "", err
		}
		if !staged || stagingHead.Get("X-Amz-Meta-Pt-Gateway-Operation") != upload.CompleteOperationID {
			reader, bytesTotal, closeReader, err := g.concatVirtualParts(upload, completion)
			if err != nil {
				return "", err
			}
			upload.ProviderPhase = "provider_stage_put_inflight"
			if err := g.saveUpload(*upload); err != nil {
				_ = closeReader()
				return "", err
			}
			resp, putErr := g.providerGatewayRequest(ctx, http.MethodPut, stagingKey, "", reader, bytesTotal, gatewayProviderHeaders(upload.Metadata, upload.CompleteOperationID))
			closeErr := closeReader()
			if putErr != nil {
				return "", putErr
			}
			etag := resp.Header.Get("ETag")
			resp.Body.Close()
			if closeErr != nil {
				return "", closeErr
			}
			if etag == "" {
				return "", fmt.Errorf("provider staging PUT omitted ETag")
			}
		}
		upload.ProviderPhase = "provider_staging_complete"
		if err := g.saveUpload(*upload); err != nil {
			return "", err
		}
	}
	// Promote only after a durable, uniquely tagged staging object exists.
	// A lost CopyObject response can be resolved by HEADing the final key for
	// this exact operation metadata; no ambiguous reservation is released.
	copyHeaders := gatewayProviderHeaders(upload.Metadata, upload.CompleteOperationID)
	copyHeaders["X-Amz-Copy-Source"] = encodeS3CopySource(g.config.Bucket, stagingKey)
	copyHeaders["X-Amz-Metadata-Directive"] = "REPLACE"
	upload.ProviderPhase = "provider_promote_inflight"
	if err := g.saveUpload(*upload); err != nil {
		return "", err
	}
	promote, err := g.providerGatewayRequest(ctx, http.MethodPut, upload.Key, "", nil, 0, copyHeaders)
	if err != nil {
		return "", err
	}
	promoteBody, readErr := io.ReadAll(io.LimitReader(promote.Body, 1<<20+1))
	promote.Body.Close()
	if readErr != nil || len(promoteBody) > 1<<20 {
		return "", fmt.Errorf("read provider promotion response: %w", readErr)
	}
	etag, parseErr := s3MutationResultETag(promoteBody)
	if parseErr != nil {
		return "", parseErr
	}
	upload.ProviderPhase, upload.ProviderETag = "provider_cleanup_pending", etag
	if err := g.saveUpload(*upload); err != nil {
		return "", err
	}
	// Do not commit logical usage while an operation-scoped physical duplicate
	// has escaped accounting. DELETE is idempotent; a lost response remains
	// cleanup-pending and recovery retries it using the same staging key.
	cleanup, cleanupErr := g.providerGatewayRequest(ctx, http.MethodDelete, stagingKey, "", nil, 0, nil)
	if cleanupErr != nil {
		return "", cleanupErr
	}
	cleanup.Body.Close()
	upload.ProviderPhase = "provider_cleanup_complete"
	if err := g.saveUpload(*upload); err != nil {
		return "", err
	}
	return etag, nil
}

func (g *sharedVolumeWriteGateway) concatVirtualParts(upload *sharedVolumeGatewayUpload, completion sharedVolumeGatewayCompleteXML) (io.Reader, int64, func() error, error) {
	readers := make([]io.Reader, 0, len(completion.Parts))
	files := make([]*os.File, 0, len(completion.Parts))
	var total int64
	for _, wanted := range completion.Parts {
		part, ok := upload.Parts[wanted.PartNumber]
		if !ok || part.ETag != wanted.ETag || part.SpoolPath == "" {
			for _, f := range files {
				_ = f.Close()
			}
			return nil, 0, nil, fmt.Errorf("selected spool part %d is unavailable", wanted.PartNumber)
		}
		f, err := os.Open(part.SpoolPath)
		if err != nil {
			for _, open := range files {
				_ = open.Close()
			}
			return nil, 0, nil, err
		}
		files = append(files, f)
		readers = append(readers, io.LimitReader(f, part.Bytes))
		total += part.Bytes
	}
	return io.MultiReader(readers...), total, func() error {
		var first error
		for _, f := range files {
			if err := f.Close(); err != nil && first == nil {
				first = err
			}
		}
		return first
	}, nil
}

func (g *sharedVolumeWriteGateway) stagingKey(operationID string) string {
	// Provider-internal namespace, deliberately outside every tenant-visible
	// `<prefix>/orgs/.../volumes/.../data` tree used by RO mounts and direct APIs.
	return strings.Trim(g.config.Prefix, "/") + "/.platinum-gateway/staging/" + g.attach.VolumeID + "/" + operationID
}

// recoverVirtualMultipart runs before a recovered writer is exposed. It first
// asks CP which reservations are unresolved, then reconciles only operations
// with a root-only WAL record. Any missing WAL or inconclusive provider state
// is a hard recovery error: retaining a reservation is safer than reopening a
// writer which could hide the evidence for an ambiguous mutation.
func (g *sharedVolumeWriteGateway) recoverVirtualMultipart(ctx context.Context) error {
	if err := os.MkdirAll(g.spoolRoot(), 0o700); err != nil {
		return err
	}
	before, err := g.gatewayOutstanding()
	if err != nil {
		return fmt.Errorf("query CP gateway recovery: %w", err)
	}
	known := map[string]bool{}
	// Reconstruct an upload from a persisted initiation intent if the host died
	// between CP's virtual UploadId response and the upload-WAL rename.
	createDir := filepath.Join(g.spoolRoot(), "creates")
	if createEntries, readErr := os.ReadDir(createDir); readErr == nil {
		for _, entry := range createEntries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			var intent sharedVolumeGatewayCreateIntent
			b, readErr := os.ReadFile(filepath.Join(createDir, entry.Name()))
			if readErr != nil || json.Unmarshal(b, &intent) != nil || intent.Key == "" || intent.OperationKey == "" {
				return fmt.Errorf("read virtual multipart create intent %s", entry.Name())
			}
			known[intent.OperationKey] = true
			if intent.Phase == "rejected" {
				// This is a durable, definitive pre-provider denial. It owns no CP
				// upload/reservation and must never be replayed as a later writer.
				continue
			}
			// The create intent is fsync'd before reserve. Replaying the exact
			// nonce is safe whether the previous process died before sending the
			// request, after CP accepted it, or after its response was lost.
			if intent.OperationID == "" || intent.VirtualUploadID == "" {
				op := sharedVolumeGatewayOperation{OperationKey: intent.OperationKey, Kind: "multipart_create", Key: intent.Key, ExistingBytes: intent.ExistingBytes, ExistingObject: intent.ExistingObject}
				if !intent.ExistingObject {
					op.ObjectDelta = 1
				}
				reservation, reserveErr := g.reserve(ctx, op)
				if reserveErr != nil {
					return fmt.Errorf("replay virtual multipart create reserve: %w", reserveErr)
				}
				if reservation.VirtualUploadID == "" || !validSharedVolumeGatewayLocalID(reservation.VirtualUploadID) {
					return fmt.Errorf("replayed virtual multipart create returned invalid upload identity")
				}
				intent.OperationID, intent.ReservationID, intent.VirtualUploadID, intent.Phase = reservation.OperationID, reservation.ReservationID, reservation.VirtualUploadID, "reserved"
				if err := g.saveCreateIntent(intent); err != nil {
					return err
				}
			}
			if _, loadErr := g.loadUpload(intent.VirtualUploadID); os.IsNotExist(loadErr) {
				upload := sharedVolumeGatewayUpload{ID: intent.VirtualUploadID, Key: intent.Key, CreateOperationKey: intent.OperationKey, CreateOperationID: intent.OperationID, CreateReservationID: intent.ReservationID, Phase: "open", Parts: map[int]sharedVolumeGatewayPart{}, PendingParts: map[int]sharedVolumeGatewayPart{}, ReservePendingParts: map[int]sharedVolumeGatewayPart{}, Metadata: intent.Metadata}
				if err := g.saveUpload(upload); err != nil {
					return err
				}
			} else if loadErr != nil {
				return loadErr
			}
			if intent.Phase != "committed" {
				op := sharedVolumeGatewayOperation{OperationKey: intent.OperationKey, Kind: "multipart_create", Key: intent.Key, ExistingBytes: intent.ExistingBytes, ExistingObject: intent.ExistingObject}
				if !intent.ExistingObject {
					op.ObjectDelta = 1
				}
				if err := g.commit(op, sharedVolumeGatewayReserveResponse{OperationID: intent.OperationID, ReservationID: intent.ReservationID}, 0, 0, "recovered-virtual-multipart-create"); err != nil {
					return err
				}
				intent.Phase = "committed"
				if err := g.saveCreateIntent(intent); err != nil {
					return err
				}
			}
		}
	} else if !os.IsNotExist(readErr) {
		return readErr
	}
	entries, err := os.ReadDir(g.spoolRoot())
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		uploadID := strings.TrimSuffix(entry.Name(), ".json")
		upload, loadErr := g.loadUpload(uploadID)
		if loadErr != nil {
			return fmt.Errorf("read virtual multipart WAL %s: %w", uploadID, loadErr)
		}
		known[upload.CreateOperationKey] = true
		if upload.CompleteOperationKey != "" {
			known[upload.CompleteOperationKey] = true
		}
		if upload.AbortOperationKey != "" {
			known[upload.AbortOperationKey] = true
		}
		for _, part := range upload.Parts {
			known[part.OperationKey] = true
		}
		for _, part := range upload.PendingParts {
			known[part.OperationKey] = true
		}
		for _, part := range upload.ReservePendingParts {
			known[part.OperationKey] = true
		}
		if err := g.recoverUpload(ctx, &upload); err != nil {
			return fmt.Errorf("recover virtual upload %s: %w", upload.ID, err)
		}
	}
	mutationDir := filepath.Join(g.spoolRoot(), "mutations")
	if mutationEntries, readErr := os.ReadDir(mutationDir); readErr == nil {
		for _, entry := range mutationEntries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			key := strings.TrimSuffix(entry.Name(), ".json")
			mutation, loadErr := g.loadMutation(key)
			if loadErr != nil {
				return fmt.Errorf("read gateway mutation WAL %s: %w", key, loadErr)
			}
			known[mutation.OperationKey] = true
			if err := g.recoverMutation(ctx, mutation); err != nil {
				return fmt.Errorf("recover gateway mutation %s: %w", mutation.OperationKey, err)
			}
		}
	} else if !os.IsNotExist(readErr) {
		return readErr
	}
	for _, operation := range before {
		if !known[operation.SpoolID] {
			return fmt.Errorf("CP has unresolved operation %s without local WAL", operation.OperationID)
		}
	}
	after, err := g.gatewayOutstanding()
	if err != nil {
		return fmt.Errorf("confirm CP gateway recovery: %w", err)
	}
	if len(after) != 0 {
		return fmt.Errorf("%d gateway operation(s) remain ambiguous", len(after))
	}
	return nil
}

type sharedVolumeGatewayOutstanding struct {
	OperationID   string `json:"operationId"`
	SpoolID       string `json:"spoolId"`
	State         string `json:"state"`
	ReservationID string `json:"reservationId"`
}

func (g *sharedVolumeWriteGateway) gatewayOutstanding() ([]sharedVolumeGatewayOutstanding, error) {
	body := g.identityBody("")
	body["capabilityId"] = g.state.CapabilityID
	var out struct {
		Operations []sharedVolumeGatewayOutstanding `json:"operations"`
	}
	if err := postJSON(fmt.Sprintf("/internal/hosts/%s/shared-volume-rw/recover", hostID), body, &out); err != nil {
		return nil, err
	}
	return out.Operations, nil
}

func (g *sharedVolumeWriteGateway) recoverUpload(ctx context.Context, upload *sharedVolumeGatewayUpload) error {
	if upload == nil {
		return fmt.Errorf("nil upload")
	}
	if upload.CreateOperationKey == "" || upload.CreateOperationID == "" {
		return fmt.Errorf("upload lacks durable create identity")
	}
	create := sharedVolumeGatewayOperation{OperationKey: upload.CreateOperationKey, Kind: "multipart_create", Key: upload.Key}
	createReservation := sharedVolumeGatewayReserveResponse{OperationID: upload.CreateOperationID, ReservationID: upload.CreateReservationID}
	if err := g.commit(create, createReservation, 0, 0, "recovered-virtual-multipart-create"); err != nil {
		return err
	}
	for number, pending := range upload.ReservePendingParts {
		op := sharedVolumeGatewayOperation{OperationKey: pending.OperationKey, Kind: "multipart_upload_part", Key: upload.Key, UploadID: upload.ID, PartNumber: number, Bytes: pending.Bytes}
		reservation, err := g.reserve(ctx, op)
		if err != nil {
			if definitiveGatewayReservationRejection(err) {
				// This candidate is local-only: its reserve response conclusively
				// says CP never admitted it, so discard its durable bytes and keep
				// progressing to the cleanup-only abort. Unknown transport/5xx
				// outcomes stay in the WAL and fail closed below.
				if err := g.removeRejectedReservePendingPart(upload, number, pending); err != nil {
					return fmt.Errorf("discard definitively rejected multipart part: %w", err)
				}
				continue
			}
			return fmt.Errorf("replay multipart part reserve: %w", err)
		}
		if upload.PendingParts == nil {
			upload.PendingParts = map[int]sharedVolumeGatewayPart{}
		}
		pending.OperationID, pending.ReservationID = reservation.OperationID, reservation.ReservationID
		upload.PendingParts[number] = pending
		delete(upload.ReservePendingParts, number)
		if err := g.saveUpload(*upload); err != nil {
			return err
		}
	}
	for number, pending := range upload.PendingParts {
		op := sharedVolumeGatewayOperation{OperationKey: pending.OperationKey, Kind: "multipart_upload_part", Key: upload.Key, UploadID: upload.ID, PartNumber: number, Bytes: pending.Bytes}
		reservation := sharedVolumeGatewayReserveResponse{OperationID: pending.OperationID, ReservationID: pending.ReservationID, State: "reserved"}
		if err := g.commit(op, reservation, 0, 0, "recovered-durable-spool"); err != nil {
			return err
		}
		if err := g.promotePendingPart(upload, number); err != nil {
			return err
		}
	}
	switch upload.Phase {
	case "open":
		// A host restart/detach has no rclone request that can safely resume an
		// open virtual upload. Resolve every local-only part above, then turn this
		// into the normal durable abort sequence. No provider request is made:
		// abort releases the prospective object and part reservations centrally.
		if upload.AbortOperationKey == "" {
			opKey, err := randomGatewayOperationKey()
			if err != nil {
				return fmt.Errorf("create orphan multipart abort identity: %w", err)
			}
			upload.AbortOperationKey = opKey
		}
		upload.Phase = "abort_reserve_pending"
		if err := g.saveUpload(*upload); err != nil {
			return err
		}
		return g.recoverUpload(ctx, upload)
	case "complete_reserve_pending":
		if upload.CompleteOperationKey == "" || len(upload.CompletionPartNumbers) == 0 {
			return fmt.Errorf("complete-reserve-pending upload lacks durable completion intent")
		}
		op := sharedVolumeGatewayOperation{OperationKey: upload.CompleteOperationKey, Kind: "multipart_complete", Key: upload.Key, UploadID: upload.ID}
		for _, number := range upload.CompletionPartNumbers {
			part, ok := upload.Parts[number]
			if !ok {
				return fmt.Errorf("completion reserve intent part %d is missing", number)
			}
			op.CompletionParts = append(op.CompletionParts, struct {
				PartNumber int    `json:"partNumber"`
				ETag       string `json:"etag"`
			}{PartNumber: number, ETag: part.ETag})
		}
		reservation, err := g.reserve(ctx, op)
		if err != nil {
			return fmt.Errorf("replay multipart completion reserve: %w", err)
		}
		upload.CompleteOperationID, upload.CompleteReservationID, upload.Phase = reservation.OperationID, reservation.ReservationID, "provider_mark_pending"
		if err := g.saveUpload(*upload); err != nil {
			return err
		}
		return g.recoverUpload(ctx, upload)
	case "abort_reserve_pending":
		if upload.AbortOperationKey == "" {
			return fmt.Errorf("abort-reserve-pending upload lacks durable abort intent")
		}
		op := sharedVolumeGatewayOperation{OperationKey: upload.AbortOperationKey, Kind: "multipart_abort", Key: upload.Key, UploadID: upload.ID}
		reservation, err := g.reserve(ctx, op)
		if err != nil {
			return fmt.Errorf("replay multipart abort reserve: %w", err)
		}
		upload.AbortOperationID, upload.AbortReservationID, upload.Phase = reservation.OperationID, reservation.ReservationID, "abort_mark_pending"
		if err := g.saveUpload(*upload); err != nil {
			return err
		}
		return g.recoverUpload(ctx, upload)
	case "provider_mark_pending":
		// The WAL reached disk after reserve but before CP recorded the exact
		// provider-inflight fence. Replaying the idempotent transition is required
		// before any S3 HEAD/list inference; otherwise a crash here could make an
		// ambiguous provider result look safe to release.
		if upload.CompleteOperationID == "" || upload.CompleteOperationKey == "" || upload.CompleteReservationID == "" {
			return fmt.Errorf("provider-mark-pending upload lacks durable completion identity")
		}
		op := sharedVolumeGatewayOperation{OperationKey: upload.CompleteOperationKey, Kind: "multipart_complete", Key: upload.Key, UploadID: upload.ID}
		reservation := sharedVolumeGatewayReserveResponse{OperationID: upload.CompleteOperationID, ReservationID: upload.CompleteReservationID}
		if err := g.markProviderInflight(op, reservation); err != nil {
			return fmt.Errorf("replay upload provider-inflight transition: %w", err)
		}
		upload.Phase = "provider_inflight"
		if err := g.saveUpload(*upload); err != nil {
			return err
		}
		return g.recoverUpload(ctx, upload)
	case "abort_mark_pending":
		if upload.AbortOperationID == "" || upload.AbortOperationKey == "" {
			return fmt.Errorf("abort-mark-pending upload lacks durable abort identity")
		}
		op := sharedVolumeGatewayOperation{OperationKey: upload.AbortOperationKey, Kind: "multipart_abort", Key: upload.Key, UploadID: upload.ID}
		reservation := sharedVolumeGatewayReserveResponse{OperationID: upload.AbortOperationID, ReservationID: upload.AbortReservationID}
		if err := g.markProviderInflight(op, reservation); err != nil {
			return fmt.Errorf("replay upload abort provider-inflight transition: %w", err)
		}
		upload.Phase = "aborted"
		if err := g.saveUpload(*upload); err != nil {
			return err
		}
		if err := g.commit(op, reservation, 0, 0, "recovered-virtual-abort"); err != nil {
			return err
		}
		return g.removeUploadSpoolParts(upload.ID)
	case "complete":
		// The provider result and completion WAL are fsync'd before the live
		// commit request. A lost CP response must therefore replay this exact
		// idempotent commit, not return early and strand its reservation forever.
		if upload.CompleteOperationID == "" || upload.CompleteOperationKey == "" || upload.CompleteReservationID == "" {
			return fmt.Errorf("complete upload lacks durable completion identity")
		}
		op := sharedVolumeGatewayOperation{OperationKey: upload.CompleteOperationKey, Kind: "multipart_complete", Key: upload.Key, UploadID: upload.ID}
		reservation := sharedVolumeGatewayReserveResponse{OperationID: upload.CompleteOperationID, ReservationID: upload.CompleteReservationID}
		if err := g.commit(op, reservation, 0, 0, "recovered-complete-wal:"+upload.CompleteOperationID); err != nil {
			return err
		}
		return g.removeUploadSpoolParts(upload.ID)
	case "aborted":
		if upload.AbortOperationID == "" || upload.AbortOperationKey == "" {
			return fmt.Errorf("aborted upload lacks durable abort identity")
		}
		op := sharedVolumeGatewayOperation{OperationKey: upload.AbortOperationKey, Kind: "multipart_abort", Key: upload.Key, UploadID: upload.ID}
		reservation := sharedVolumeGatewayReserveResponse{OperationID: upload.AbortOperationID, ReservationID: upload.AbortReservationID}
		if err := g.commit(op, reservation, 0, 0, "recovered-virtual-abort"); err != nil {
			return err
		}
		return g.removeUploadSpoolParts(upload.ID)
	case "provider_inflight":
		if upload.CompleteOperationID == "" || upload.CompleteOperationKey == "" {
			return fmt.Errorf("provider inflight upload lacks durable completion identity")
		}
		header, found, err := g.providerHead(ctx, upload.Key)
		if err != nil {
			return err
		}
		if found && header.Get("X-Amz-Meta-Pt-Gateway-Operation") == upload.CompleteOperationID {
			// The final object is durable, but the staging duplicate is still part
			// of this mutation's physical footprint. Persist cleanup-pending and
			// finish the idempotent DELETE before logical accounting commits.
			upload.ProviderPhase, upload.ProviderETag = "provider_cleanup_pending", header.Get("ETag")
			if upload.ProviderETag == "" {
				return fmt.Errorf("recovered provider object lacks completion ETag")
			}
			if err := g.saveUpload(*upload); err != nil {
				return err
			}
			completion := sharedVolumeGatewayCompleteXML{}
			etag, err := g.flushVirtualMultipart(ctx, upload, completion)
			if err != nil {
				return err
			}
			op := sharedVolumeGatewayOperation{OperationKey: upload.CompleteOperationKey, Kind: "multipart_complete", Key: upload.Key, UploadID: upload.ID}
			reservation := sharedVolumeGatewayReserveResponse{OperationID: upload.CompleteOperationID, ReservationID: upload.CompleteReservationID}
			if err := g.commit(op, reservation, 0, 0, "recovered-final-head:"+upload.CompleteOperationID); err != nil {
				return err
			}
			upload.Phase, upload.CompletionETag = "complete", etag
			if err := g.saveUpload(*upload); err != nil {
				return err
			}
			return g.removeUploadSpoolParts(upload.ID)
		}
		completion := sharedVolumeGatewayCompleteXML{}
		for _, number := range upload.CompletionPartNumbers {
			part, ok := upload.Parts[number]
			if !ok {
				return fmt.Errorf("completion part %d is missing", number)
			}
			completion.Parts = append(completion.Parts, struct {
				PartNumber int    `xml:"PartNumber"`
				ETag       string `xml:"ETag"`
			}{PartNumber: number, ETag: part.ETag})
		}
		if len(completion.Parts) == 0 {
			return fmt.Errorf("provider inflight upload has no durable completion manifest")
		}
		etag, err := g.flushVirtualMultipart(ctx, upload, completion)
		if err != nil {
			return err
		}
		op := sharedVolumeGatewayOperation{OperationKey: upload.CompleteOperationKey, Kind: "multipart_complete", Key: upload.Key, UploadID: upload.ID}
		reservation := sharedVolumeGatewayReserveResponse{OperationID: upload.CompleteOperationID, ReservationID: upload.CompleteReservationID}
		if err := g.commit(op, reservation, 0, 0, "recovered-provider-replay:"+upload.CompleteOperationID); err != nil {
			return err
		}
		upload.Phase, upload.CompletionETag = "complete", etag
		if err := g.saveUpload(*upload); err != nil {
			return err
		}
		return g.removeUploadSpoolParts(upload.ID)
	default:
		return fmt.Errorf("unknown virtual upload phase %q", upload.Phase)
	}
}

func (g *sharedVolumeWriteGateway) recoverMutation(ctx context.Context, mutation sharedVolumeGatewayMutation) error {
	if mutation.Phase == "complete" {
		// Copy/delete write their provider-success WAL before the live CP commit.
		// Retrying that commit is safe and is required after a lost CP response.
		// Deletes intentionally have no positive-growth quota reservation, so an
		// empty reservation id is valid for that kind. The operation id and WAL
		// nonce still provide the exact idempotent accounting identity.
		if mutation.OperationKey == "" || mutation.OperationID == "" || (mutation.Kind != "delete" && mutation.ReservationID == "") {
			return fmt.Errorf("complete %s mutation lacks durable identity", mutation.Kind)
		}
		op := sharedVolumeGatewayOperation{OperationKey: mutation.OperationKey, Kind: mutation.Kind, Key: mutation.Key, SourceKey: mutation.SourceKey}
		reservation := sharedVolumeGatewayReserveResponse{OperationID: mutation.OperationID, ReservationID: mutation.ReservationID}
		return g.commit(op, reservation, mutation.ActualBytes, mutation.ActualObjects, "recovered-complete-"+mutation.Kind+":"+mutation.OperationID)
	}
	op := sharedVolumeGatewayOperation{OperationKey: mutation.OperationKey, Kind: mutation.Kind, Key: mutation.Key, SourceKey: mutation.SourceKey, Bytes: mutation.RequestedBytes, ObjectDelta: mutation.RequestedObjects, ActualBytes: mutation.ActualBytes}
	if mutation.Phase == "reserve_pending" {
		if mutation.OperationKey == "" || mutation.Kind == "" || mutation.Key == "" {
			return fmt.Errorf("reserve-pending mutation lacks durable intent")
		}
		reservation, err := g.reserve(ctx, op)
		if err != nil {
			return fmt.Errorf("replay %s reserve: %w", mutation.Kind, err)
		}
		mutation.OperationID, mutation.ReservationID, mutation.Phase = reservation.OperationID, reservation.ReservationID, "provider_mark_pending"
		if err := g.saveMutation(mutation); err != nil {
			return err
		}
		return g.recoverMutation(ctx, mutation)
	}
	reservation := sharedVolumeGatewayReserveResponse{OperationID: mutation.OperationID, ReservationID: mutation.ReservationID}
	if mutation.Phase == "provider_mark_pending" {
		// Persisted before the provider call: replay CP's idempotent transition
		// first, then and only then infer the provider result below.
		if mutation.OperationKey == "" || mutation.OperationID == "" || (mutation.Kind != "delete" && mutation.ReservationID == "") {
			return fmt.Errorf("provider-mark-pending %s mutation lacks durable identity", mutation.Kind)
		}
		if err := g.markProviderInflight(op, reservation); err != nil {
			return fmt.Errorf("replay %s provider-inflight transition: %w", mutation.Kind, err)
		}
		mutation.Phase = "provider_inflight"
		if err := g.saveMutation(mutation); err != nil {
			return err
		}
	}
	if mutation.Phase != "provider_inflight" {
		return fmt.Errorf("unknown provider mutation phase %q", mutation.Phase)
	}
	switch mutation.Kind {
	case "copy":
		header, found, err := g.providerHead(ctx, mutation.Key)
		if err != nil {
			return err
		}
		if !found || header.Get("X-Amz-Meta-Pt-Gateway-Operation") != mutation.OperationID {
			// No operation marker means the provider request may never have left
			// the old process. Reissue the idempotent copy only while the source is
			// still byte-identical to the fsynced preflight; this prevents a replay
			// from copying newer data under an older quota reservation.
			sourceHeader, sourceFound, sourceErr := g.providerHead(ctx, mutation.SourceKey)
			if sourceErr != nil {
				return sourceErr
			}
			sourceBytes, parseErr := strconv.ParseInt(sourceHeader.Get("Content-Length"), 10, 64)
			if !sourceFound || mutation.SourceETag == "" || sourceHeader.Get("ETag") != mutation.SourceETag || parseErr != nil || sourceBytes != mutation.SourceBytes {
				return fmt.Errorf("copy source changed while provider outcome was ambiguous")
			}
			copyHeaders := gatewayProviderHeaders(gatewayObjectMetadata(sourceHeader), mutation.OperationID)
			copyHeaders["X-Amz-Copy-Source"] = encodeS3CopySource(g.config.Bucket, mutation.SourceKey)
			copyHeaders["X-Amz-Copy-Source-If-Match"] = mutation.SourceETag
			copyHeaders["X-Amz-Metadata-Directive"] = "REPLACE"
			resp, copyErr := g.providerGatewayRequest(ctx, http.MethodPut, mutation.Key, "", nil, 0, copyHeaders)
			if copyErr != nil {
				return copyErr
			}
			body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20+1))
			resp.Body.Close()
			etag, parseResultErr := s3MutationResultETag(body)
			if readErr != nil || len(body) > 1<<20 || parseResultErr != nil {
				return fmt.Errorf("read replayed copy response: %v %v", readErr, parseResultErr)
			}
			mutation.ResponseStatus, mutation.ResponseBody, mutation.ResponseETag = resp.StatusCode, body, etag
			mutation.Phase = "complete"
			if err := g.saveMutation(mutation); err != nil {
				return err
			}
		}
	case "delete":
		_, found, err := g.providerHead(ctx, mutation.Key)
		if err != nil {
			return err
		}
		if found {
			// DELETE is idempotent and mounted RW is the sole writer authority.
			// During recovery no guest is exposed and direct APIs are fenced by
			// the opening/open capability, so reissuing cannot remove a legitimate
			// concurrent recreation.
			resp, deleteErr := g.providerGatewayRequest(ctx, http.MethodDelete, mutation.Key, "", nil, 0, nil)
			if deleteErr != nil {
				return deleteErr
			}
			body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20+1))
			resp.Body.Close()
			if readErr != nil || len(body) > 1<<20 {
				return fmt.Errorf("read replayed delete response: %v", readErr)
			}
			mutation.ResponseStatus, mutation.ResponseBody, mutation.ResponseETag = resp.StatusCode, body, resp.Header.Get("ETag")
			mutation.Phase = "complete"
			if err := g.saveMutation(mutation); err != nil {
				return err
			}
		}
	default:
		return fmt.Errorf("unknown provider mutation kind %q", mutation.Kind)
	}
	if err := g.commit(op, reservation, mutation.ActualBytes, mutation.ActualObjects, "recovered-"+mutation.Kind+":"+mutation.OperationID); err != nil {
		return err
	}
	mutation.Phase = "complete"
	return g.saveMutation(mutation)
}

func (g *sharedVolumeWriteGateway) providerHead(ctx context.Context, key string) (http.Header, bool, error) {
	endpoint, err := canonicalSharedVolumeEndpoint(g.config.Endpoint)
	if err != nil {
		return nil, false, err
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, false, err
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/" + g.config.Bucket + "/" + key
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, u.String(), nil)
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signer.SignV4(*req, g.config.AccessKey, g.config.SecretKey, "", g.config.Region)
	resp, err := g.client.Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, false, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, false, fmt.Errorf("provider HEAD returned %s", resp.Status)
	}
	return resp.Header.Clone(), true, nil
}

func (g *sharedVolumeWriteGateway) providerGatewayRequest(ctx context.Context, method, key, rawQuery string, body io.Reader, contentLength int64, headers map[string]string) (*http.Response, error) {
	endpoint, err := canonicalSharedVolumeEndpoint(g.config.Endpoint)
	if err != nil {
		return nil, err
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/" + g.config.Bucket + "/" + key
	u.RawPath = ""
	u.RawQuery = rawQuery
	req, err := http.NewRequestWithContext(ctx, method, u.String(), body)
	if err != nil {
		return nil, err
	}
	req.ContentLength = contentLength
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	signer.SignV4(*req, g.config.AccessKey, g.config.SecretKey, "", g.config.Region)
	resp, err := g.client.Do(req)
	if err != nil {
		return nil, err
	}
	if (resp.StatusCode < 200 || resp.StatusCode >= 300) && !(method == http.MethodDelete && resp.StatusCode == http.StatusNotFound) {
		defer resp.Body.Close()
		return nil, fmt.Errorf("provider returned %s", resp.Status)
	}
	return resp, nil
}

// writeSharedVolumeWriteGatewayRcloneConfig is intentionally separate from the
// read-only config writer. The real endpoint and provider credentials never
// enter rclone's process environment or its root-only config file.
func writeSharedVolumeWriteGatewayRcloneConfig(filename string, c sharedVolumeConfig, gateway *sharedVolumeWriteGateway) error {
	if gateway == nil || gateway.state.Address == "" || gateway.state.AccessKey == "" || gateway.state.SecretKey == "" {
		return fmt.Errorf("shared-volume write gateway is unavailable")
	}
	body := "[platinum-volume]\n" +
		"type = s3\nprovider = Other\n" +
		"access_key_id = " + gateway.state.AccessKey + "\n" +
		"secret_access_key = " + gateway.state.SecretKey + "\n" +
		"endpoint = http://" + gateway.state.Address + "\n" +
		"region = " + c.Region + "\nforce_path_style = true\n" +
		// These are S3-backend options, not global rclone transfer knobs. Keeping
		// them in the root-only remote config avoids rclone synthesizing an
		// overridden remote name (for example platinum-volume{i...}), which would
		// fail the gateway's exact source identity check.
		"upload_cutoff = 0\nupload_concurrency = 1\n"
	return os.WriteFile(filename, []byte(body), 0o600)
}

// rclone must force CreateMultipartUpload for even an empty file. VFS write
// caching is off because it can acknowledge close before quota rejection; all
// dirty bytes instead land in the root-only gateway spool after CP admission.
func sharedVolumeWriteGatewayFuseArgs(c sharedVolumeConfig, source, hostMount, configPath, cacheDir, rcSocket string) []string {
	args := sharedVolumeFuseArgs(c, source, hostMount, configPath, cacheDir, rcSocket, false)
	for i := 0; i+1 < len(args); i++ {
		switch args[i] {
		case "--vfs-cache-mode":
			args[i+1] = "off"
		case "--vfs-write-back":
			args[i+1] = "0s"
		}
	}
	// A quota/CP outage must become a bounded filesystem error, not leave a
	// tenant writer retrying accounting mutations indefinitely. Reads do not use
	// this path. One retry tolerates a transient loopback hiccup without turning
	// an unavailable CP into delayed unbounded dirty data.
	return append(args, "--transfers", "1", "--checkers", "1", "--multi-thread-streams", "0", "--retries", "1", "--low-level-retries", "1")
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func (g *sharedVolumeWriteGateway) remoteObjectSize(ctx context.Context, bucket, key string) (int64, bool, error) {
	endpoint, err := canonicalSharedVolumeEndpoint(g.config.Endpoint)
	if err != nil {
		return 0, false, err
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return 0, false, err
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/" + bucket + "/" + strings.TrimPrefix(key, "/")
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, u.String(), nil)
	if err != nil {
		return 0, false, err
	}
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	req.Header.Set("X-Amz-Date", time.Now().UTC().Format("20060102T150405Z"))
	signer.SignV4(*req, g.config.AccessKey, g.config.SecretKey, "", g.config.Region)
	response, err := g.client.Do(req)
	if err != nil {
		return 0, false, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNotFound {
		return 0, false, nil
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return 0, false, fmt.Errorf("HEAD object returned %s", response.Status)
	}
	size, err := strconv.ParseInt(response.Header.Get("Content-Length"), 10, 64)
	if err != nil || size < 0 {
		return 0, false, fmt.Errorf("HEAD object returned invalid content length")
	}
	return size, true, nil
}

func (g *sharedVolumeWriteGateway) keyAllowed(key string) bool {
	prefix := sharedVolumeSource(g.config, g.attach.OrgID, g.attach.VolumeID, g.attach.Subpath)
	return key == prefix || strings.HasPrefix(key, prefix+"/")
}

func (g *sharedVolumeWriteGateway) allowedListRequest(r *http.Request, key string) bool {
	if r.Method != http.MethodGet || key != "" {
		return false
	}
	// rclone lists at the bucket root with the attached path in prefix. Never
	// widen an empty prefix: that would disclose other orgs' object names.
	prefix := r.URL.Query().Get("prefix")
	return prefix != "" && g.keyAllowed(strings.TrimSuffix(prefix, "/"))
}

func (g *sharedVolumeWriteGateway) requestTarget(r *http.Request) (string, string, error) {
	if r.URL.RawPath != "" && strings.Contains(strings.ToLower(r.URL.RawPath), "%2f") {
		return "", "", fmt.Errorf("encoded path separator")
	}
	p := strings.TrimPrefix(r.URL.EscapedPath(), "/")
	if p == "" || strings.Contains(p, "//") {
		return "", "", fmt.Errorf("invalid path")
	}
	parts := strings.Split(p, "/")
	if len(parts) < 1 || parts[0] == "" {
		return "", "", fmt.Errorf("bucket")
	}
	bucket, err := url.PathUnescape(parts[0])
	if err != nil {
		return "", "", err
	}
	key := ""
	if len(parts) > 1 {
		key, err = url.PathUnescape(strings.Join(parts[1:], "/"))
		if err != nil {
			return "", "", err
		}
	}
	if strings.ContainsAny(key, "\\\x00") || hasDotPathSegment(key) {
		return "", "", fmt.Errorf("bad key")
	}
	return bucket, key, nil
}

func parseCopySource(source string) (string, string, error) {
	source = strings.TrimPrefix(source, "/")
	parts := strings.SplitN(source, "/", 2)
	if len(parts) != 2 {
		return "", "", fmt.Errorf("bad copy source")
	}
	bucket, err := url.PathUnescape(parts[0])
	if err != nil {
		return "", "", err
	}
	key, err := url.PathUnescape(parts[1])
	if err != nil {
		return "", "", err
	}
	if strings.ContainsAny(key, "\\\x00") || hasDotPathSegment(key) {
		return "", "", fmt.Errorf("bad copy source key")
	}
	return bucket, key, nil
}

// S3 CopyObject defines x-amz-copy-source as an already URL-encoded path.
// Encode UTF-8 bytes exactly once, preserving key separators but not '+', '%'
// or '#': those bytes otherwise change meaning across strict S3 providers.
func encodeS3CopySource(bucket, key string) string {
	encodeSegment := func(value string) string {
		const hexUpper = "0123456789ABCDEF"
		var out strings.Builder
		for i := 0; i < len(value); i++ {
			b := value[i]
			if (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '-' || b == '_' || b == '.' || b == '~' {
				out.WriteByte(b)
				continue
			}
			out.WriteByte('%')
			out.WriteByte(hexUpper[b>>4])
			out.WriteByte(hexUpper[b&0x0f])
		}
		return out.String()
	}
	segments := strings.Split(key, "/")
	for i := range segments {
		segments[i] = encodeSegment(segments[i])
	}
	return "/" + encodeSegment(bucket) + "/" + strings.Join(segments, "/")
}

func hasDotPathSegment(key string) bool {
	for _, segment := range strings.Split(key, "/") {
		if segment == "." || segment == ".." {
			return true
		}
	}
	return false
}

func (g *sharedVolumeWriteGateway) forward(r *http.Request, bucket string) (*http.Response, error) {
	endpoint, err := canonicalSharedVolumeEndpoint(g.config.Endpoint)
	if err != nil {
		return nil, err
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	_, key, err := g.requestTarget(r)
	if err != nil {
		return nil, err
	}
	// URL.Path is decoded. Leaving RawPath empty asks net/url to perform the
	// one canonical escape pass, avoiding %20 -> %2520 while preserving a
	// literal percent as %25.
	u.Path = strings.TrimRight(u.Path, "/") + "/" + bucket
	if key != "" {
		u.Path += "/" + key
	}
	u.RawPath = ""
	u.RawQuery = r.URL.RawQuery
	req, err := http.NewRequestWithContext(r.Context(), r.Method, u.String(), r.Body)
	if err != nil {
		return nil, err
	}
	req.ContentLength = r.ContentLength
	for k, values := range r.Header {
		if strings.EqualFold(k, "Authorization") || strings.EqualFold(k, "Host") || strings.EqualFold(k, "X-Amz-Date") || strings.EqualFold(k, "X-Amz-Security-Token") {
			continue
		}
		if strings.HasPrefix(strings.ToLower(k), "x-amz-") && !allowedGatewayAMZHeader(k) {
			continue
		}
		req.Header[k] = append([]string(nil), values...)
	}
	if payload := r.Header.Get("x-amz-content-sha256"); payload != "" {
		req.Header.Set("X-Amz-Content-Sha256", payload)
	}
	req.Header.Set("X-Amz-Date", time.Now().UTC().Format("20060102T150405Z"))
	signer.SignV4(*req, g.config.AccessKey, g.config.SecretKey, "", g.config.Region)
	return g.client.Do(req)
}

func allowedGatewayAMZHeader(key string) bool {
	key = strings.ToLower(key)
	if strings.HasPrefix(key, "x-amz-meta-") || strings.HasPrefix(key, "x-amz-checksum-") || strings.HasPrefix(key, "x-amz-copy-source-if-") || strings.HasPrefix(key, "x-amz-server-side-encryption") {
		return true
	}
	switch key {
	case "x-amz-content-sha256", "x-amz-copy-source", "x-amz-acl", "x-amz-storage-class", "x-amz-tagging", "x-amz-website-redirect-location", "x-amz-metadata-directive", "x-amz-copy-source-range":
		return true
	}
	return false
}

// gatewayObjectMetadata is the small, destination-safe subset that must
// survive virtual multipart staging and server-side copies. Credentials,
// signed request material, ACLs, tags, and arbitrary x-amz controls are never
// copied into a later provider request.
func gatewayObjectMetadata(headers http.Header) map[string]string {
	metadata := map[string]string{}
	for _, name := range []string{"Content-Type", "Content-Encoding", "Content-Disposition", "Cache-Control", "Expires"} {
		if value := strings.TrimSpace(headers.Get(name)); value != "" {
			metadata[name] = value
		}
	}
	for name, values := range headers {
		if !strings.HasPrefix(strings.ToLower(name), "x-amz-meta-") || len(values) != 1 {
			continue
		}
		if value := strings.TrimSpace(values[0]); value != "" {
			metadata[http.CanonicalHeaderKey(name)] = value
		}
	}
	return metadata
}

func gatewayProviderHeaders(metadata map[string]string, operationID string) map[string]string {
	headers := map[string]string{}
	for name, value := range metadata {
		headers[name] = value
	}
	headers["X-Amz-Meta-Pt-Gateway-Operation"] = operationID
	return headers
}

func copyGatewayResponse(w http.ResponseWriter, response *http.Response) {
	for k, values := range response.Header {
		if strings.EqualFold(k, "Authorization") || strings.EqualFold(k, "Set-Cookie") {
			continue
		}
		for _, value := range values {
			w.Header().Add(k, value)
		}
	}
	w.WriteHeader(response.StatusCode)
	_, _ = io.Copy(w, response.Body)
}

func s3MutationResultETag(body []byte) (string, error) {
	var result struct {
		XMLName xml.Name
		Code    string `xml:"Code"`
		Message string `xml:"Message"`
		ETag    string `xml:"ETag"`
	}
	if err := xml.Unmarshal(body, &result); err != nil {
		return "", fmt.Errorf("invalid S3 mutation XML: %w", err)
	}
	if result.XMLName.Local == "Error" || result.Code != "" {
		return "", fmt.Errorf("S3 mutation returned embedded error")
	}
	if result.ETag == "" {
		return "", fmt.Errorf("S3 mutation response omitted ETag")
	}
	return result.ETag, nil
}

type s3GatewayErrorBody struct {
	XMLName xml.Name `xml:"Error"`
	Code    string   `xml:"Code"`
	Message string   `xml:"Message"`
}

func s3GatewayError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	_ = xml.NewEncoder(w).Encode(s3GatewayErrorBody{Code: code, Message: message})
}

// verifySigV4 authenticates the local rclone request before parsing any S3
// operation.  It intentionally accepts UNSIGNED-PAYLOAD (normal rclone S3
// behaviour) only after the full canonical request signature verifies.
func (g *sharedVolumeWriteGateway) verifySigV4(r *http.Request) error {
	if len(r.Header.Values("Authorization")) != 1 || len(r.Header.Values("X-Amz-Date")) != 1 || len(r.Header.Values("X-Amz-Content-Sha256")) != 1 {
		return fmt.Errorf("ambiguous signed headers")
	}
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") {
		return fmt.Errorf("missing auth")
	}
	fields := map[string]string{}
	for _, part := range strings.Split(strings.TrimPrefix(auth, "AWS4-HMAC-SHA256 "), ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			return fmt.Errorf("auth")
		}
		if _, exists := fields[k]; exists {
			return fmt.Errorf("duplicate auth field")
		}
		fields[k] = v
	}
	credential, signed, signature := fields["Credential"], fields["SignedHeaders"], fields["Signature"]
	bits := strings.Split(credential, "/")
	if len(bits) != 5 || subtle.ConstantTimeCompare([]byte(bits[0]), []byte(g.state.AccessKey)) != 1 || bits[2] != g.config.Region || bits[3] != "s3" || bits[4] != "aws4_request" {
		return fmt.Errorf("credential")
	}
	if len(r.Header.Get("X-Amz-Date")) < 8 || bits[1] != r.Header.Get("X-Amz-Date")[:8] {
		return fmt.Errorf("credential date")
	}
	date, err := time.Parse("20060102T150405Z", r.Header.Get("X-Amz-Date"))
	if err != nil || time.Since(date) > 15*time.Minute || time.Until(date) > 5*time.Minute {
		return fmt.Errorf("date")
	}
	canonicalHeaders, err := canonicalGatewayHeaders(r, signed)
	if err != nil {
		return err
	}
	payload := r.Header.Get("X-Amz-Content-Sha256")
	if payload == "" {
		return fmt.Errorf("payload hash")
	}
	if payload != "UNSIGNED-PAYLOAD" && !isHexSHA256(payload) {
		return fmt.Errorf("payload hash")
	}
	canonical := strings.Join([]string{r.Method, canonicalGatewayPath(r.URL), canonicalGatewayQuery(r.URL), canonicalHeaders, signed, payload}, "\n")
	scope := strings.Join(bits[1:], "/")
	stringToSign := "AWS4-HMAC-SHA256\n" + r.Header.Get("X-Amz-Date") + "\n" + scope + "\n" + sha256Hex([]byte(canonical))
	key := hmacSHA256([]byte("AWS4"+g.state.SecretKey), []byte(bits[1]))
	key = hmacSHA256(key, []byte(bits[2]))
	key = hmacSHA256(key, []byte(bits[3]))
	key = hmacSHA256(key, []byte("aws4_request"))
	expected := hex.EncodeToString(hmacSHA256(key, []byte(stringToSign)))
	if subtle.ConstantTimeCompare([]byte(expected), []byte(signature)) != 1 {
		return fmt.Errorf("signature")
	}
	return nil
}

func canonicalGatewayHeaders(r *http.Request, signed string) (string, error) {
	if signed == "" {
		return "", fmt.Errorf("headers")
	}
	names := strings.Split(signed, ";")
	previous := ""
	var b strings.Builder
	for _, name := range names {
		name = strings.ToLower(name)
		if name == "" || name <= previous {
			return "", fmt.Errorf("headers")
		}
		previous = name
		var values []string
		if name == "host" {
			values = []string{r.Host}
		} else {
			values = r.Header.Values(name)
		}
		if len(values) == 0 {
			return "", fmt.Errorf("signed header missing")
		}
		normalized := make([]string, len(values))
		for i, v := range values {
			normalized[i] = strings.Join(strings.Fields(v), " ")
		}
		b.WriteString(name)
		b.WriteByte(':')
		b.WriteString(strings.Join(normalized, ","))
		b.WriteByte('\n')
	}
	return b.String(), nil
}

func canonicalGatewayPath(u *url.URL) string {
	p := u.EscapedPath()
	if p == "" {
		return "/"
	}
	return p
}
func canonicalGatewayQuery(u *url.URL) string {
	values := u.Query()
	parts := make([]string, 0)
	for key, vals := range values {
		if len(vals) == 0 {
			vals = []string{""}
		}
		for _, value := range vals {
			parts = append(parts, awsEscape(key)+"="+awsEscape(value))
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, "&")
}
func awsEscape(v string) string { return strings.ReplaceAll(url.QueryEscape(v), "+", "%20") }
func sha256Hex(v []byte) string { sum := sha256.Sum256(v); return hex.EncodeToString(sum[:]) }
func hmacSHA256(key, value []byte) []byte {
	h := hmac.New(sha256.New, key)
	_, _ = h.Write(value)
	return h.Sum(nil)
}
func isHexSHA256(v string) bool {
	if len(v) != 64 {
		return false
	}
	_, err := hex.DecodeString(v)
	return err == nil
}
