package main

// Shared-volume credentials (apps/api/src/vol/sharedfsAccess.ts, checked by
// metad in hosts/sharedfs/internal/metad/access.go). The control plane
// issues one per volume this host serves an attachment of: host id, volume,
// read-only or read/write, ten minutes. This agent keeps it in
// <dataRoot>/sharedfs/<volumeId>/cred, one file for both client slots (their
// metad ids are <host>/<vol> and <host>/<vol>/b, both covered by the host
// id); each client re-reads the file when it changes and hands the new one
// to metad in band, so a renewal never costs a reconnect.
//
// Renewed on the reconcile (every 30 s, one call for all volumes) once it is
// sharedfsCredRenewAge old (or half its lifetime, if that is shorter), and at
// once when an attachment needs read/write and the file holds read-only. So
// a mount rides out a control plane outage of its lifetime less that age
// and one reconcile (10 min - 2 min - 30 s = 7.5 min at least), and a host
// keeps a volume at most one lifetime (10 min) after the control plane
// stopped vouching for it.
// Once no attachment of a volume is left the file is removed and nothing is
// renewed: metad ends the clients' sessions at expiry, if the client was not
// stopped first. A control plane that issues none (older, or no shared
// secret) leaves clients running without one, as before.

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

func sharedfsCredFile(volumeID string) string { return filepath.Join(sharedfsDir(volumeID), "cred") }

// sharedfsCredRenewAge: a credential this old is renewed. Far ahead of its
// expiry, so most of its lifetime is left to ride out a control plane
// outage; its lifetime (the control plane's) bounds revocation.
const sharedfsCredRenewAge = 2 * time.Minute

// sharedfsCredClaims is what this agent reads back from a credential.
type sharedfsCredClaims struct {
	Mode  string `json:"m"`
	Iat   int64  `json:"iat"`
	Exp   int64  `json:"exp"`
	Nonce string `json:"n"`
}

func sharedfsReadCred(volumeID string) (sharedfsCredClaims, bool) {
	var c sharedfsCredClaims
	b, err := os.ReadFile(sharedfsCredFile(volumeID))
	if err != nil {
		return c, false
	}
	parts := strings.Split(strings.TrimSpace(string(b)), ".")
	if len(parts) != 3 {
		return c, false
	}
	js, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || json.Unmarshal(js, &c) != nil {
		return c, false
	}
	return c, true
}

// sharedfsNeedsRW: an attachment of the volume on this host writes.
func sharedfsNeedsRW(volumeID string) bool {
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	for _, atts := range volShares {
		for _, a := range atts {
			if a.Kind == sharedfsKind && a.VolumeID == volumeID && !a.ReadOnly {
				return true
			}
		}
	}
	return false
}

// sharedfsCredStale: the volume needs a new credential now.
func sharedfsCredStale(volumeID string, now time.Time) bool {
	c, ok := sharedfsReadCred(volumeID)
	if !ok {
		return true
	}
	if c.Mode != "rw" && sharedfsNeedsRW(volumeID) {
		return true
	}
	age := (c.Exp - c.Iat) / 2
	if r := int64(sharedfsCredRenewAge / time.Second); r < age {
		age = r
	}
	return now.Unix() >= c.Iat+age
}

var (
	sharedfsCredMu     sync.Mutex // one renewal call at a time
	sharedfsCredWarned bool
	// sharedfsCredRefused: the volumes the control plane's last answer left
	// out (it vouches for no attachment of them on this host), under
	// sharedfsCredMu. Cleared by an answer that carries one.
	sharedfsCredRefused = map[string]bool{}
)

// sharedfsRefused reports whether the control plane's last answer about the
// volume carried no credential: it sees no attachment of it on this host. A
// client started for it is refused by a metad that requires one ("access: a
// credential is required") and exits, so it is not started (sharedfsStart).
// An unanswered call (an older control plane, no shared secret, an outage)
// refuses nothing: clients then run without one, as before.
func sharedfsRefused(volumeID string) bool {
	sharedfsCredMu.Lock()
	defer sharedfsCredMu.Unlock()
	return sharedfsCredRefused[volumeID]
}

// sharedfsRenewCreds renews the credentials of the volumes that need one
// (all of vols with force). Volumes the control plane no longer vouches for
// lose their file.
func sharedfsRenewCreds(vols []string, force bool) {
	sharedfsCredMu.Lock()
	defer sharedfsCredMu.Unlock()
	now := time.Now()
	var need []string
	for _, v := range vols {
		if force || sharedfsCredStale(v, now) {
			need = append(need, v)
		}
	}
	if len(need) == 0 {
		return
	}
	var out struct {
		Credentials []struct {
			VolumeID string `json:"volumeId"`
			Token    string `json:"token"`
		} `json:"credentials"`
	}
	if err := postJSONTimeout("/internal/hosts/"+hostID+"/vol/sharedfs/credentials", map[string]any{"volumeIds": need}, &out, 10*time.Second); err != nil {
		if !sharedfsCredWarned {
			sharedfsCredWarned = true
			log.Printf("[host-agent] sharedfs: no credentials from the control plane (%v); clients run without one", err)
		}
		return
	}
	sharedfsCredWarned = false
	got := map[string]bool{}
	for _, c := range out.Credentials {
		if c.Token == "" || !sharedfsIn(need, c.VolumeID) {
			continue
		}
		delete(sharedfsCredRefused, c.VolumeID) // vouched for, whether or not it is stored below
		if err := os.MkdirAll(sharedfsDir(c.VolumeID), 0o700); err != nil {
			continue
		}
		if err := writeFileAtomic(sharedfsCredFile(c.VolumeID), []byte(c.Token+"\n"), 0o600); err != nil {
			log.Printf("[host-agent] sharedfs: store the credential of %s: %v", c.VolumeID, err)
			continue
		}
		got[c.VolumeID] = true
	}
	vouched := map[string]bool{}
	for _, c := range out.Credentials {
		if c.Token != "" {
			vouched[c.VolumeID] = true
		}
	}
	for _, v := range need {
		if !got[v] {
			// no attachment of it left here, as the control plane sees it
			_ = os.Remove(sharedfsCredFile(v))
		}
		if !vouched[v] {
			sharedfsCredRefused[v] = true
		}
	}
}

// sharedfsForgetRefusal drops what is known of the volume's credential
// answers (its client was stopped).
func sharedfsForgetRefusal(volumeID string) {
	sharedfsCredMu.Lock()
	delete(sharedfsCredRefused, volumeID)
	sharedfsCredMu.Unlock()
}

func sharedfsIn(xs []string, x string) bool {
	for _, y := range xs {
		if y == x {
			return true
		}
	}
	return false
}

// sharedfsEnsureCred makes the volume's credential cover what its
// attachments need before a share is granted, and waits (briefly) until a
// running client has handed a widened one to metad.
func sharedfsEnsureCred(volumeID string) {
	before, had := sharedfsReadCred(volumeID)
	if !sharedfsCredStale(volumeID, time.Now()) {
		return
	}
	sharedfsRenewCreds([]string{volumeID}, true)
	after, ok := sharedfsReadCred(volumeID)
	if !ok || !had || before.Mode == after.Mode {
		return
	}
	applied := filepath.Join(sharedfsSlotDir(volumeID, sharedfsCurrent(volumeID)), "cache", "cred.applied")
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if b, err := os.ReadFile(applied); err == nil && strings.TrimSpace(string(b)) == after.Nonce {
			return
		}
		if sharedfsAlive(volumeID) == 0 {
			return // it reads the new one when it starts
		}
	}
	log.Printf("[host-agent] sharedfs: the client of %s has not applied its %s credential yet", volumeID, after.Mode)
}

// sharedfsCredArgs: the client's -cred argument, when the client binary
// takes one (an older binary would refuse the flag and never mount).
func sharedfsCredArgs(volumeID string) []string {
	if !sharedfsBinTakesCred() {
		return nil
	}
	return []string{"-cred", sharedfsCredFile(volumeID)}
}

// sharedfsCredFlag caches the client binary's `mount -h` per mtime (the
// flags it takes).
var sharedfsCredFlag struct {
	sync.Mutex
	mt   time.Time
	help string
}

func sharedfsBinTakesCred() bool { return sharedfsBinTakes("-cred") }

// sharedfsBinTakes: the client binary's mount command takes flag.
func sharedfsBinTakes(flag string) bool {
	st, err := os.Stat(sharedfsBin)
	if err != nil {
		return false
	}
	sharedfsCredFlag.Lock()
	defer sharedfsCredFlag.Unlock()
	if !st.ModTime().Equal(sharedfsCredFlag.mt) {
		out, err := exec.Command(sharedfsBin, "mount", "-h").CombinedOutput()
		var ee *exec.ExitError
		if err != nil && !errors.As(err, &ee) {
			return false // not run at all: try again next time
		}
		sharedfsCredFlag.mt, sharedfsCredFlag.help = st.ModTime(), string(out)
	}
	return strings.Contains(sharedfsCredFlag.help, "  "+flag+" ")
}

// sharedfsTLSArgs: the client's -tls-pins argument when the host sets
// PT_SHAREDFS_TLS_PINS. A binary without the flag is not started at all
// rather than started in plaintext: the host was told to encrypt.
func sharedfsTLSArgs() ([]string, error) {
	if sharedfsTLSPins == "" {
		return nil, nil
	}
	if !sharedfsBinTakes("-tls-pins") {
		return nil, fmt.Errorf("PT_SHAREDFS_TLS_PINS is set but %s takes no -tls-pins: not starting a client in plaintext", sharedfsBin)
	}
	return []string{"-tls-pins", sharedfsTLSPins}, nil
}
