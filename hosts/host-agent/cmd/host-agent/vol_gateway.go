package main

// The volume gateway (internal/volgw) runs in host-agent itself, not in the
// volume daemon: it mounts nothing, so an agent restart only costs in-flight
// file requests, which the CP retries. It serves /v1/vol-gw/ on the :18048
// listener behind that listener's TLS, mTLS and bearer checks, and runs the
// volume.gateway.* host commands (merge, subimage, mkempty).
//
// Grants: the CP signs X-Pt-Vol-Grant with its cache-grant key material and
// sends the public keys on every heartbeat (volGrantKeys). Until the first
// beat delivers them the gateway refuses every file request.

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

var volGW atomic.Pointer[volgw.Gateway]

// volGatewayInit builds the gateway once S3 is configured. Idempotent.
func volGatewayInit() {
	if volGW.Load() != nil || s3Client == nil {
		return
	}
	root := "vol"
	if p := s3Client.KeyPrefix(); p != "" {
		root = p + "/vol"
	}
	par := parseEnvInt("PT_VOL_PARALLELISM", 64)
	st := volimg.NewS3Store(volimg.S3Config{Client: s3Client.Mc(), Bucket: s3Client.Bucket(), Root: root, Parallelism: par})
	// A commit acknowledged moments ago on another host may have its
	// metadata only in the control plane still.
	st.SetMetaFallback(volStoreMetaFallback)
	// A fast-acked block not in S3 yet: this host's daemon holds it (it
	// wrote it) or reads it from the L2.
	st.SetBlockFallback(func(ctx context.Context, org, sha string) ([]byte, error) {
		c := volClient()
		if c == nil {
			return nil, errVolUnavailable
		}
		return c.Block(ctx, org, sha)
	})
	// The gateway's walks (a moved or copied folder, a subimage, a merge
	// without a base index) take the same budget as the daemon's.
	log.Printf("[host-agent] volume gateway index walk budget %d MiB", volWalkBudget()>>20)
	gw, err := volgw.New(volgw.Config{
		HostID:      hostID,
		Store:       st,
		Helper:      volHelperPath,
		ScratchDir:  filepath.Join(volDataDir(), "gw"),
		ImageTool:   volImageTool,
		Parallelism: par,
		CP:          volGWCP{},
		Logf:        log.Printf,
		// A conversion's chunks are deduplicated through the control
		// plane's chunk catalog, as a mount's format 2 commits are.
		Catalog: func(volumeID string) volimg.ChunkCatalog { return volCatalog{volumeID: volumeID} },
		// One drive merge in this many checks its indexes against full
		// walks (0: 32, below 0: never), on heads up to the entry cap. The
		// check reports and never fails a merge unless ENFORCE is 1.
		IndexCheckEvery:      parseEnvInt("PT_VOL_INDEX_CHECK_EVERY", 0),
		IndexCheckMaxEntries: int64(parseEnvInt("PT_VOL_INDEX_CHECK_MAX_ENTRIES", 0)),
		IndexCheckEnforce:    parseEnvInt("PT_VOL_INDEX_CHECK_ENFORCE", 0) == 1,
	})
	if err != nil {
		log.Printf("[host-agent] volume gateway: %v", err)
		return
	}
	volGW.Store(gw)
	log.Printf("[host-agent] volume gateway ready (store root %s)", root)
	volLoadGrantKeys()
}

// volGrantKeysFile keeps the last grant keyring the control plane sent (public
// keys only), so a restarted agent serves the gateway at once instead of
// answering 403 until its first heartbeat reply.
func volGrantKeysFile() string { return filepath.Join(volDataDir(), "gw", "grant-keys.json") }

type volSavedGrantKeys struct {
	HostID string `json:"hostId"`
	Ring   string `json:"ring"`
}

func volLoadGrantKeys() {
	b, err := os.ReadFile(volGrantKeysFile())
	if err != nil {
		return
	}
	var saved volSavedGrantKeys
	if json.Unmarshal(b, &saved) != nil || saved.HostID == "" || saved.HostID != hostID {
		return
	}
	keys, _, err := regionalcache.DecodeGrantPublicKeyRing(saved.Ring)
	if err != nil {
		return
	}
	if gw := volGW.Load(); gw != nil && gw.SetGrantKeys(keys, hostID) == nil {
		sig := hostID + "\x00" + saved.Ring
		volGrantKeysSeen.Store(&sig)
		log.Printf("[host-agent] volume gateway: %d saved grant key(s) installed", len(keys))
	}
}

// volGWCP is the gateway's one host->CP call.
type volGWCP struct{}

func (volGWCP) CompleteMerge(ctx context.Context, body volgw.MergeComplete) (volgw.MergeCompleteResp, error) {
	return volCompleteMerge(ctx, body, func(ctx context.Context) (volgw.MergeCompleteResp, error) {
		var out volgw.MergeCompleteResp
		err := volPost(ctx, volPath("merges/complete"), body, &out, 120*time.Second)
		return out, err
	})
}

// volExtendMerge asks the control plane to hold running merge cmdID for d
// more from now (vol/hostApi.ts hostExtendMerge), and returns what it
// granted.
func volExtendMerge(cmdID string) func(ctx context.Context, d time.Duration) (time.Duration, error) {
	return func(ctx context.Context, d time.Duration) (time.Duration, error) {
		var out struct {
			RemainingS int64 `json:"remainingS"`
		}
		err := volPost(ctx, volPath("merges/%s/extend", url.PathEscape(cmdID)), map[string]any{"seconds": int64(d / time.Second)}, &out, 20*time.Second)
		if err != nil {
			return 0, volExtendErr(err)
		}
		return time.Duration(out.RemainingS) * time.Second, nil
	}
}

// volExtendErr reads a refused extension. 409: the control plane no longer
// holds the merge. A control plane without the route answers 404, or 403
// host_credential_confined (its host-credential allowlist predates it): the
// run keeps its deadline instead of asking on every tick.
func volExtendErr(err error) error {
	var se *httpStatusError
	if errors.As(err, &se) {
		switch {
		case se.status == http.StatusConflict:
			return volgw.ErrLeaseLost
		case se.status == http.StatusNotFound,
			se.status == http.StatusForbidden && strings.Contains(se.body, "host_credential_confined"):
			return fmt.Errorf("%w: %v", volgw.ErrLeaseUnsupported, err)
		}
	}
	return err
}

// volMergeCompleteBudget bounds how long a finished merge keeps resending
// its completion through a control plane that cannot answer.
var volMergeCompleteBudget = 3 * time.Minute

// volCompleteMerge sends a finished merge's completion, and sends it again
// while the control plane answers with a transient error (a database that is
// briefly unavailable, a shed or a dropped connection). The merge itself is
// done and its commit is stored; failing here throws all of that away and the
// control plane runs the whole batch again. The CP answers a completion whose
// commit it already recorded with that commit, so a resend is safe.
func volCompleteMerge(ctx context.Context, body volgw.MergeComplete, send func(context.Context) (volgw.MergeCompleteResp, error)) (volgw.MergeCompleteResp, error) {
	deadline := time.Now().Add(volMergeCompleteBudget)
	wait := time.Second
	for {
		out, err := send(ctx)
		if err == nil || !volTransientCPErr(err) || ctx.Err() != nil {
			return out, err
		}
		d := wait
		var se *httpStatusError
		if errors.As(err, &se) && se.retryAfter > 0 {
			d = se.retryAfter
			if d > 15*time.Second {
				d = 15 * time.Second
			}
		}
		if time.Now().Add(d).After(deadline) {
			return out, err
		}
		log.Printf("[host-agent] volume gateway: merge complete of %s: %v; sending again in %s", body.CommitID, err, d)
		select {
		case <-ctx.Done():
			return out, err
		case <-time.After(d):
		}
		if wait *= 2; wait > 15*time.Second {
			wait = 15 * time.Second
		}
	}
}

// volTransientCPErr reports a control plane answer worth sending again: no
// answer at all, or 429, 502, 503 or 504.
func volTransientCPErr(err error) bool {
	var se *httpStatusError
	if errors.As(err, &se) {
		switch se.status {
		case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return true
		}
		return false
	}
	return !errors.Is(err, context.Canceled)
}

// volGrantKeyring is the heartbeat's volGrantKeys field.
type volGrantKeyring struct {
	Purpose     string                         `json:"purpose"`
	ActiveKeyID string                         `json:"active_kid"`
	Keys        []regionalcache.GrantPublicKey `json:"keys"`
}

var volGrantKeysSeen atomic.Pointer[string]

// volNoteGrantKeys installs the CP's gateway grant keys when they changed.
func volNoteGrantKeys(ring *volGrantKeyring) {
	gw := volGW.Load()
	if ring == nil || gw == nil {
		return
	}
	if ring.Purpose != volgw.GrantPurpose {
		log.Printf("[host-agent] volume gateway: grant keyring purpose %q refused", ring.Purpose)
		return
	}
	canonical, err := json.Marshal(regionalcache.GrantPublicKeyRing{ActiveKeyID: ring.ActiveKeyID, Keys: ring.Keys})
	if err != nil {
		return
	}
	sig := hostID + "\x00" + string(canonical)
	if prev := volGrantKeysSeen.Load(); prev != nil && *prev == sig {
		return
	}
	keys, _, err := regionalcache.DecodeGrantPublicKeyRing(string(canonical))
	if err != nil {
		log.Printf("[host-agent] volume gateway: grant keyring refused: %v", err)
		return
	}
	if err := gw.SetGrantKeys(keys, hostID); err != nil {
		log.Printf("[host-agent] volume gateway: grant keyring refused: %v", err)
		return
	}
	volGrantKeysSeen.Store(&sig)
	log.Printf("[host-agent] volume gateway: %d grant key(s) installed (active %s)", len(keys), ring.ActiveKeyID)
	if b, err := json.Marshal(volSavedGrantKeys{HostID: hostID, Ring: string(canonical)}); err == nil {
		_ = os.MkdirAll(filepath.Dir(volGrantKeysFile()), 0o700)
		if err := os.WriteFile(volGrantKeysFile(), b, 0o600); err != nil {
			log.Printf("[host-agent] volume gateway: save grant keys: %v", err)
		}
	}
}

// volGatewayHTTP is the /v1/vol-gw/ handler on the :18048 listener. The
// bearer is the listener's own; the grant inside is checked by volgw.
func volGatewayHTTP(expectedHeader []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), expectedHeader) != 1 {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte("bad token"))
			return
		}
		gw := volGW.Load()
		if gw == nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"code":"unavailable","error":"this host serves no volume gateway"}`))
			return
		}
		// Bodies run up to 64 MiB (write) through a slow client; same
		// per-request bound as the other :18048 paths.
		_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(execVsockDeadline))
		gw.Handler().ServeHTTP(w, r)
	}
}

// volGatewayCommand runs a volume.gateway.* host command. An API error (for
// example sub_path_too_large with its byte count) lands in the result as
// {code, error, ...extra} so the CP answers with the same code.
func volGatewayCommand(ctx context.Context, c hostCommand) (res any, msg string, ok bool) {
	if !strings.HasPrefix(c.Op, "volume.gateway.") {
		return nil, "", false
	}
	// The gateway parses guest-written images: a bug one trips fails this
	// command, never the host-agent (and every sandbox it serves).
	defer func() {
		if p := recover(); p != nil {
			captureErr(fmt.Errorf("%s: panic: %v", c.Op, p), "vol.gateway_panic", map[string]string{"op": c.Op, "commandId": c.ID})
			res, msg, ok = map[string]any{"code": "internal"}, fmt.Sprintf("%s: internal error", c.Op), true
		}
	}()
	gw := volGW.Load()
	if gw == nil {
		return map[string]any{"code": "unavailable", "retryable": true}, "this host serves no volume gateway", true
	}
	var err error
	switch c.Op {
	case "volume.gateway.merge":
		var req volgw.MergeReq
		if err = json.Unmarshal(c.Payload, &req); err != nil {
			err = fmt.Errorf("volume.gateway.merge: invalid payload: %w", err)
			break
		}
		req.CommandID = c.ID
		// The control plane sizes the merge's deadline to its side commits
		// (mergeVisibilityTimeoutS) and fails it there; its hand-off is then
		// refused. The run asks it for more while it makes progress
		// (volgw.MergeLease), and ends when that deadline passes: running
		// on would only hold the volume's lock against the retry.
		if dl, ok := cmdExecDeadline(c); ok {
			req.Lease = &volgw.MergeLease{Until: dl, Window: time.Duration(*c.VisibilityTimeoutS) * time.Second, Extend: volExtendMerge(c.ID)}
		}
		res, err = gw.Merge(ctx, req)
	case "volume.gateway.subimage":
		var req volgw.SubImageReq
		if err = json.Unmarshal(c.Payload, &req); err != nil {
			err = fmt.Errorf("volume.gateway.subimage: invalid payload: %w", err)
			break
		}
		res, err = gw.SubImage(ctx, req)
	case "volume.gateway.convert":
		// Format 1 to 2 (volgw/convert.go): recipes and packs for the head
		// image's blocks, verified. Writes no commit; the control plane flips
		// the volume's format on the verified result.
		var req volgw.ConvertReq
		if err = json.Unmarshal(c.Payload, &req); err != nil {
			err = fmt.Errorf("volume.gateway.convert: invalid payload: %w", err)
			break
		}
		res, err = gw.Convert(ctx, req)
	case "volume.gateway.redact":
		// An admin's redaction (volgw/redact.go): finds the redacted
		// commits' content in the volume's other commits and, when asked and
		// none serves it live, zeroes it where it is residue. The control
		// plane records the new image shas and puts each image.json in place.
		var req volgw.RedactReq
		if err = json.Unmarshal(c.Payload, &req); err != nil {
			err = fmt.Errorf("volume.gateway.redact: invalid payload: %w", err)
			break
		}
		res, err = gw.Redact(ctx, req)
	case "volume.gateway.mkempty":
		var req struct {
			SizeGiB int `json:"sizeGiB"`
		}
		if err = json.Unmarshal(c.Payload, &req); err != nil {
			err = fmt.Errorf("volume.gateway.mkempty: invalid payload: %w", err)
			break
		}
		res, err = gw.MkEmpty(ctx, req.SizeGiB)
	case "volume.gateway.mkrootfs":
		var req struct {
			volgw.MkRootfsReq
			TemplateID       string `json:"templateId"`
			ManifestS3Key    string `json:"manifestS3Key"`
			ManifestS3Bucket string `json:"manifestS3Bucket"`
			TotalSizeBytes   int64  `json:"totalSizeBytes"`
		}
		if err = json.Unmarshal(c.Payload, &req); err != nil {
			err = fmt.Errorf("volume.gateway.mkrootfs: invalid payload: %w", err)
			break
		}
		// A chunked template this host has not materialized yet.
		if _, serr := os.Stat(req.Source); serr != nil && req.ManifestS3Key != "" && casMat != nil {
			if err = casMat.MaterializeFrom(chunkclass.With(ctx, chunkclass.Labels{Class: chunkclass.Template, Cause: chunkclass.CauseVolume}), req.ManifestS3Bucket, req.TemplateID, req.ManifestS3Key, req.Source, req.TotalSizeBytes); err != nil {
				err = fmt.Errorf("volume.gateway.mkrootfs: materialize template: %w", err)
				break
			}
		}
		res, err = gw.MkRootfs(ctx, req.MkRootfsReq)
	default:
		return nil, "unknown op: " + c.Op, true
	}
	if err != nil {
		if r, ok := volgw.ErrorResult(err); ok {
			return r, err.Error(), true
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return map[string]any{"code": "unavailable", "retryable": true}, err.Error(), true
		}
		return nil, err.Error(), true
	}
	return res, "", true
}
