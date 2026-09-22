package main

import (
	cryptorand "crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// This fence deliberately owns no root/attachment mutex. Callers enter before
// taking those locks; closure can therefore drain admissions without an
// ancestor-lock cycle. State is durable so a restart never reopens a closure.
var juicefsClosureAdmission = struct {
	sync.Mutex
	closed bool
	active int
	pins   map[string]int
	// Process-local uncertainty is set whenever a cancellation persistence
	// boundary reports an error after its state may have become visible. The
	// durable record remains the restart source of truth; while this process
	// knows an error occurred, status stays explicitly pending until an exact
	// retry completes the same barriers.
	retirementUncertain map[string]bool
	// A Close first contributes an unresolved, process-local fence.  It is
	// transferred to exactly one durable owner only after that owner's marker
	// barriers complete.  Retirements retain that contribution until their own
	// terminal barriers complete; neither path may clear another Close.
	generation      uint64
	unresolved      map[uint64]juicefsClosureAdmissionCloseContribution
	owners          map[string]juicefsClosureAdmissionContribution
	pending         map[string]juicefsClosureAdmissionContribution
	activity        map[string]bool
	initializedRoot string
	changed         *sync.Cond
}{}
var juicefsClosureAdmissionRoot = "/var/lib/platinum/juicefs/transport-closure-admission"
var juicefsClosureAdmissionDrainDeadline = 30 * time.Second
var juicefsClosureAdmissionAfterMemoryClose func()
var juicefsClosureAdmissionOpenMarker = os.OpenFile
var juicefsClosureAdmissionSync = juicefsClosureAdmissionSyncDir
var juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON
var juicefsClosureAdmissionRemove = os.Remove

func init() { juicefsClosureAdmission.changed = sync.NewCond(&juicefsClosureAdmission.Mutex) }

type juicefsClosureAdmissionOwner struct {
	Owner             string `json:"owner"`
	Token             string `json:"token"`
	MarkerIncarnation string `json:"markerIncarnation,omitempty"`
}

type juicefsClosureAdmissionMarker struct {
	Version     int    `json:"version"`
	Incarnation string `json:"incarnation"`
}

type juicefsClosureAdmissionContribution struct {
	Token             string
	Generation        uint64
	MarkerIncarnation string
}
type juicefsClosureAdmissionCloseContribution struct {
	Root  string
	Owner string
	Token string
}

const (
	juicefsClosureAdmissionMaxRecords     = 128
	juicefsClosureAdmissionMaxRecordBytes = 64 << 10
	juicefsClosureAdmissionNeverAcquired  = "never_acquired"
	juicefsClosureAdmissionRemoveOwner    = "remove_owner_only"
	juicefsClosureAdmissionRemoveMarker   = "remove_owner_and_marker"
)

// A retirement is deliberately distinct from released-owners.  Generic owner
// release is an operational completion record; this one is a durable promise
// that a cancelled, unconsumed absence intent may never recreate its fence.
// Acquired records alone authorize a last-owner cleanup on replay.
type juicefsClosureAdmissionRetirement struct {
	Owner             string    `json:"owner"`
	Token             string    `json:"token"`
	Acquired          bool      `json:"acquired"`
	Disposition       string    `json:"disposition,omitempty"`
	MarkerIncarnation string    `json:"markerIncarnation,omitempty"`
	CleanupComplete   bool      `json:"cleanupComplete"`
	RetiredAt         time.Time `json:"retiredAt"`
}

// Released owner records predate marker incarnations.  New records pin their
// exact last-marker claim before unlink; old records remain readable history
// but never acquire authority over a later marker epoch.
type juicefsClosureAdmissionReleasedOwner struct {
	Owner             string `json:"owner"`
	Token             string `json:"token"`
	Disposition       string `json:"disposition,omitempty"`
	MarkerIncarnation string `json:"markerIncarnation,omitempty"`
	CleanupComplete   bool   `json:"cleanupComplete"`
}

func juicefsClosureAdmissionOwnersRoot() string {
	return filepath.Join(juicefsClosureAdmissionRoot, "owners")
}
func juicefsClosureAdmissionReleasedRoot() string {
	return filepath.Join(juicefsClosureAdmissionRoot, "released-owners")
}
func juicefsClosureAdmissionRetirementsRoot() string {
	return filepath.Join(juicefsClosureAdmissionRoot, "cancelled-owners")
}
func juicefsClosureAdmissionOwnerPath(owner string) string {
	h := sha256.Sum256([]byte(owner))
	return filepath.Join(juicefsClosureAdmissionOwnersRoot(), hex.EncodeToString(h[:])+".json")
}
func juicefsClosureAdmissionReleasedPath(owner string) string {
	h := sha256.Sum256([]byte(owner))
	return filepath.Join(juicefsClosureAdmissionReleasedRoot(), hex.EncodeToString(h[:])+".json")
}
func juicefsClosureAdmissionRetirementPath(owner string) string {
	h := sha256.Sum256([]byte(owner))
	return filepath.Join(juicefsClosureAdmissionRetirementsRoot(), hex.EncodeToString(h[:])+".json")
}
func juicefsClosureAdmissionRetirementUncertainKey(owner string) string {
	return juicefsClosureAdmissionRoot + "\x00" + owner
}
func juicefsClosureAdmissionMarkRetirementUncertainLocked(owner string) {
	if juicefsClosureAdmission.retirementUncertain == nil {
		juicefsClosureAdmission.retirementUncertain = map[string]bool{}
	}
	juicefsClosureAdmission.retirementUncertain[juicefsClosureAdmissionRetirementUncertainKey(owner)] = true
}
func juicefsClosureAdmissionClearRetirementUncertainLocked(owner string) {
	if juicefsClosureAdmission.retirementUncertain != nil {
		delete(juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmissionRetirementUncertainKey(owner))
	}
}
func juicefsClosureAdmissionContributionKey(owner string) string {
	return juicefsClosureAdmissionRoot + "\x00" + owner
}
func juicefsClosureAdmissionMarkActivityLocked() {
	if juicefsClosureAdmission.activity == nil {
		juicefsClosureAdmission.activity = map[string]bool{}
	}
	juicefsClosureAdmission.activity[juicefsClosureAdmissionRoot] = true
}
func juicefsClosureAdmissionBeginCloseContributionLocked(owner, token string) uint64 {
	juicefsClosureAdmission.generation++
	if juicefsClosureAdmission.generation == 0 {
		juicefsClosureAdmission.generation++
	}
	if juicefsClosureAdmission.unresolved == nil {
		juicefsClosureAdmission.unresolved = map[uint64]juicefsClosureAdmissionCloseContribution{}
	}
	juicefsClosureAdmission.unresolved[juicefsClosureAdmission.generation] = juicefsClosureAdmissionCloseContribution{Root: juicefsClosureAdmissionRoot, Owner: owner, Token: token}
	juicefsClosureAdmission.closed = true
	return juicefsClosureAdmission.generation
}
func juicefsClosureAdmissionAttributeCloseToOwnerLocked(owner, token, incarnation string, generation uint64) {
	if juicefsClosureAdmission.owners == nil {
		juicefsClosureAdmission.owners = map[string]juicefsClosureAdmissionContribution{}
	}
	key := juicefsClosureAdmissionContributionKey(owner)
	if current, ok := juicefsClosureAdmission.owners[key]; !ok || current.Token != token {
		juicefsClosureAdmission.owners[key] = juicefsClosureAdmissionContribution{Token: token, Generation: generation, MarkerIncarnation: incarnation}
	}
	for invocation, unresolved := range juicefsClosureAdmission.unresolved {
		if unresolved.Root == juicefsClosureAdmissionRoot && unresolved.Owner == owner && unresolved.Token == token && invocation <= generation {
			delete(juicefsClosureAdmission.unresolved, invocation)
		}
	}
}
func juicefsClosureAdmissionMarkCancellationPendingLocked(owner, token string) error {
	key := juicefsClosureAdmissionContributionKey(owner)
	if current, ok := juicefsClosureAdmission.pending[key]; ok {
		if current.Token != token {
			return errors.New("JuiceFS closure admission cancellation contribution conflicts")
		}
		return nil
	}
	contribution, ok := juicefsClosureAdmission.owners[key]
	if !ok || contribution.Token != token {
		return errors.New("JuiceFS closure admission owner has no attributable acquisition")
	}
	if juicefsClosureAdmission.pending == nil {
		juicefsClosureAdmission.pending = map[string]juicefsClosureAdmissionContribution{}
	}
	juicefsClosureAdmission.pending[key] = contribution
	return nil
}
func juicefsClosureAdmissionFinishOwnCancellationContributionLocked(owner, token string) {
	key := juicefsClosureAdmissionContributionKey(owner)
	if contribution, ok := juicefsClosureAdmission.pending[key]; ok && contribution.Token == token {
		delete(juicefsClosureAdmission.pending, key)
	}
	if contribution, ok := juicefsClosureAdmission.owners[key]; ok && contribution.Token == token {
		delete(juicefsClosureAdmission.owners, key)
	}
}
func juicefsClosureAdmissionSyncDir(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	err = d.Sync()
	_ = d.Close()
	return err
}
func juicefsClosureAdmissionReadOwner(owner string) (juicefsClosureAdmissionOwner, error) {
	var s juicefsClosureAdmissionOwner
	info, err := juicefsClosureAdmissionOwnerInfo(owner)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || juicefsClosureAdmissionReadBoundedJSON(juicefsClosureAdmissionOwnerPath(owner), &s) != nil || s.Owner != owner || s.Token == "" {
		return s, errors.New("JuiceFS closure admission owner is unavailable")
	}
	return s, nil
}
func juicefsClosureAdmissionReadReleasedOwnerLocked(owner string) (juicefsClosureAdmissionReleasedOwner, error) {
	var released juicefsClosureAdmissionReleasedOwner
	root, err := os.Lstat(juicefsClosureAdmissionRoot)
	if err != nil || !root.IsDir() || root.Mode()&os.ModeSymlink != 0 {
		return released, errors.New("JuiceFS closure admission release is unavailable")
	}
	dir, err := os.Lstat(juicefsClosureAdmissionReleasedRoot())
	if err != nil || !dir.IsDir() || dir.Mode()&os.ModeSymlink != 0 {
		return released, errors.New("JuiceFS closure admission release is unavailable")
	}
	path := juicefsClosureAdmissionReleasedPath(owner)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return released, errors.New("JuiceFS closure admission release is unavailable")
	}
	if err := juicefsClosureAdmissionReadBoundedJSON(path, &released); err != nil || released.Owner != owner || released.Token == "" || !juicefsClosureAdmissionReleasedValid(released) {
		return released, errors.New("JuiceFS closure admission release is malformed")
	}
	return released, nil
}
func juicefsClosureAdmissionReleasedValid(released juicefsClosureAdmissionReleasedOwner) bool {
	if released.Disposition == "" {
		return released.MarkerIncarnation == ""
	}
	if released.Disposition == juicefsClosureAdmissionRemoveOwner {
		return released.MarkerIncarnation == ""
	}
	return released.Disposition == juicefsClosureAdmissionRemoveMarker && juicefsClosureAdmissionValidIncarnation(released.MarkerIncarnation)
}

// Validate every parent before consuming an owner file. A successful JSON
// read alone is not evidence that the target or one of its parents was not a
// symlink at the time admission ownership was observed.
func juicefsClosureAdmissionOwnerInfo(owner string) (os.FileInfo, error) {
	root, err := os.Lstat(juicefsClosureAdmissionRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, os.ErrNotExist
		}
		return nil, err
	}
	if !root.IsDir() || root.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("JuiceFS closure admission owner root is malformed")
	}
	dir, err := os.Lstat(juicefsClosureAdmissionOwnersRoot())
	if err != nil {
		if os.IsNotExist(err) {
			return nil, os.ErrNotExist
		}
		return nil, err
	}
	if !dir.IsDir() || dir.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("JuiceFS closure admission owner directory is malformed")
	}
	return os.Lstat(juicefsClosureAdmissionOwnerPath(owner))
}

// juicefsClosureAdmissionReadRetirementLocked treats only a checked ENOENT as
// no retirement.  A close must never make a new directory or marker before
// this read: malformed, symlinked, or unreadable retained state is a fence.
func juicefsClosureAdmissionReadRetirementLocked(owner string) (juicefsClosureAdmissionRetirement, bool, error) {
	var r juicefsClosureAdmissionRetirement
	root, err := os.Lstat(juicefsClosureAdmissionRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return r, false, nil
		}
		return r, false, errors.New("JuiceFS closure admission retirement root is unavailable")
	}
	if !root.IsDir() || root.Mode()&os.ModeSymlink != 0 {
		return r, false, errors.New("JuiceFS closure admission retirement root is malformed")
	}
	dir, err := os.Lstat(juicefsClosureAdmissionRetirementsRoot())
	if err != nil {
		if os.IsNotExist(err) {
			return r, false, nil
		}
		return r, false, errors.New("JuiceFS closure admission retirement directory is unavailable")
	}
	if !dir.IsDir() || dir.Mode()&os.ModeSymlink != 0 {
		return r, false, errors.New("JuiceFS closure admission retirement directory is malformed")
	}
	path := juicefsClosureAdmissionRetirementPath(owner)
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return r, false, nil
		}
		return r, false, errors.New("JuiceFS closure admission retirement is unavailable")
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return r, false, errors.New("JuiceFS closure admission retirement is malformed")
	}
	if err := juicefsClosureAdmissionReadBoundedJSON(path, &r); err != nil || r.Owner != owner || r.Token == "" || r.RetiredAt.IsZero() || !juicefsClosureAdmissionRetirementValid(r) {
		return r, false, errors.New("JuiceFS closure admission retirement is malformed")
	}
	return r, true, nil
}
func juicefsClosureAdmissionRetirementValid(r juicefsClosureAdmissionRetirement) bool {
	if !r.Acquired {
		return r.Disposition == "" || (r.Disposition == juicefsClosureAdmissionNeverAcquired && r.MarkerIncarnation == "")
	}
	if r.Disposition == "" { // pre-incarnation record: safe only while owner remains present.
		return !r.CleanupComplete
	}
	if r.Disposition == juicefsClosureAdmissionRemoveOwner {
		return r.MarkerIncarnation == ""
	}
	if r.Disposition != juicefsClosureAdmissionRemoveMarker || len(r.MarkerIncarnation) != 64 {
		return false
	}
	_, err := hex.DecodeString(r.MarkerIncarnation)
	return err == nil
}

func juicefsClosureAdmissionOwnerStateLocked(owner, token string) (bool, error) {
	info, err := juicefsClosureAdmissionOwnerInfo(owner)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, errors.New("JuiceFS closure admission owner is unavailable")
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return false, errors.New("JuiceFS closure admission owner is malformed")
	}
	current, err := juicefsClosureAdmissionReadOwner(owner)
	if err != nil {
		return false, errors.New("JuiceFS closure admission owner is malformed")
	}
	if current.Token != token {
		return false, errors.New("JuiceFS closure admission owner conflicts")
	}
	return true, nil
}

func juicefsClosureAdmissionReadBoundedJSON(path string, value any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, juicefsClosureAdmissionMaxRecordBytes+1))
	if err != nil || len(b) > juicefsClosureAdmissionMaxRecordBytes {
		return errors.New("JuiceFS closure admission record is oversized or unreadable")
	}
	return json.Unmarshal(b, value)
}
func juicefsClosureAdmissionReadDirBounded(path string) ([]os.DirEntry, error) {
	d, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	entries, err := d.ReadDir(juicefsClosureAdmissionMaxRecords + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if len(entries) > juicefsClosureAdmissionMaxRecords {
		return nil, errors.New("JuiceFS closure admission record limit exceeded")
	}
	return entries, nil
}

// Like ReadDirBounded, but bounds only committed-looking records. A crash can
// leave arbitrarily many temp files; retaining them in a slice would make the
// recovery path itself unbounded.
func juicefsClosureAdmissionReadRecordsBounded(path string) ([]os.DirEntry, error) {
	d, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	var records []os.DirEntry
	for {
		batch, readErr := d.ReadDir(64)
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return nil, readErr
		}
		for _, entry := range batch {
			if strings.HasSuffix(entry.Name(), ".tmp") || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			if len(records) >= juicefsClosureAdmissionMaxRecords {
				return nil, errors.New("JuiceFS closure admission record limit exceeded")
			}
			records = append(records, entry)
		}
		if errors.Is(readErr, io.EOF) || len(batch) == 0 {
			break
		}
	}
	return records, nil
}
func juicefsClosureAdmissionReserveRecordLocked(dir, path string, additional int) error {
	info, err := os.Lstat(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return errors.New("JuiceFS closure admission record directory is unavailable")
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("JuiceFS closure admission record directory is malformed")
	}
	entries, err := juicefsClosureAdmissionReadRecordsBounded(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.Name() == filepath.Base(path) {
			return nil
		}
	}
	if len(entries)+additional > juicefsClosureAdmissionMaxRecords {
		return errors.New("JuiceFS closure admission record limit exceeded")
	}
	return nil
}
func juicefsClosureAdmissionMarkerPath() string {
	return filepath.Join(juicefsClosureAdmissionRoot, "closed")
}
func juicefsClosureAdmissionReadMarkerLocked() (juicefsClosureAdmissionMarker, bool, bool, error) {
	var marker juicefsClosureAdmissionMarker
	root, rootErr := os.Lstat(juicefsClosureAdmissionRoot)
	if rootErr != nil {
		if os.IsNotExist(rootErr) {
			return marker, false, false, nil
		}
		return marker, false, false, errors.New("JuiceFS closure admission fence is unreadable")
	}
	if !root.IsDir() || root.Mode()&os.ModeSymlink != 0 {
		return marker, false, false, errors.New("JuiceFS closure admission fence marker is invalid")
	}
	info, err := os.Lstat(juicefsClosureAdmissionMarkerPath())
	if err != nil {
		if os.IsNotExist(err) {
			return marker, false, false, nil
		}
		return marker, false, false, errors.New("JuiceFS closure admission fence is unreadable")
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0o077 != 0 || info.Size() > juicefsClosureAdmissionMaxRecordBytes {
		return marker, false, false, errors.New("JuiceFS closure admission fence marker is invalid")
	}
	f, err := os.Open(juicefsClosureAdmissionMarkerPath())
	if err != nil {
		return marker, false, false, errors.New("JuiceFS closure admission fence is unreadable")
	}
	b, readErr := io.ReadAll(io.LimitReader(f, juicefsClosureAdmissionMaxRecordBytes+1))
	_ = f.Close()
	if readErr != nil || len(b) > juicefsClosureAdmissionMaxRecordBytes {
		return marker, false, false, errors.New("JuiceFS closure admission fence is unreadable")
	}
	if len(b) == 0 {
		return marker, true, true, nil
	}
	if json.Unmarshal(b, &marker) != nil || marker.Version != 1 || len(marker.Incarnation) != 64 {
		return marker, false, false, errors.New("JuiceFS closure admission fence marker is invalid")
	}
	if _, err := hex.DecodeString(marker.Incarnation); err != nil {
		return marker, false, false, errors.New("JuiceFS closure admission fence marker is invalid")
	}
	return marker, true, false, nil
}
func juicefsClosureAdmissionNewMarker() (juicefsClosureAdmissionMarker, error) {
	b := make([]byte, 32)
	if _, err := cryptorand.Read(b); err != nil {
		return juicefsClosureAdmissionMarker{}, err
	}
	return juicefsClosureAdmissionMarker{Version: 1, Incarnation: hex.EncodeToString(b)}, nil
}
func juicefsClosureAdmissionWriteMarkerLocked(marker juicefsClosureAdmissionMarker) error {
	f, err := juicefsClosureAdmissionOpenMarker(juicefsClosureAdmissionMarkerPath(), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil && !os.IsExist(err) {
		return err
	}
	if err == nil {
		b, marshalErr := json.Marshal(marker)
		if marshalErr != nil {
			_ = f.Close()
			return marshalErr
		}
		if _, err = f.Write(b); err == nil {
			err = f.Sync()
		}
		closeErr := f.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot)
}
func juicefsClosureAdmissionUpgradeLegacyMarkerLocked() (juicefsClosureAdmissionMarker, error) {
	owners, err := juicefsClosureAdmissionOwnersLocked()
	if err != nil {
		return juicefsClosureAdmissionMarker{}, err
	}
	incarnation := ""
	for _, owner := range owners {
		if owner.Owner == "legacy" && owner.Token == "legacy-unresolved" {
			continue
		}
		if owner.MarkerIncarnation == "" {
			continue
		}
		if incarnation != "" && incarnation != owner.MarkerIncarnation {
			return juicefsClosureAdmissionMarker{}, errors.New("JuiceFS closure admission legacy owner migration conflicts")
		}
		incarnation = owner.MarkerIncarnation
	}
	marker := juicefsClosureAdmissionMarker{Version: 1, Incarnation: incarnation}
	if marker.Incarnation == "" {
		marker, err = juicefsClosureAdmissionNewMarker()
		if err != nil {
			return marker, err
		}
	}
	// First migrate every attributable owner. A crash here leaves the legacy
	// marker plus an all-or-partial same-incarnation owner set; a later caller
	// deterministically resumes this migration instead of inventing an epoch.
	for _, owner := range owners {
		if owner.Owner == "legacy" && owner.Token == "legacy-unresolved" {
			continue
		}
		if owner.MarkerIncarnation == marker.Incarnation {
			continue
		}
		owner.MarkerIncarnation = marker.Incarnation
		if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionOwnerPath(owner.Owner), owner); err != nil {
			return marker, err
		}
	}
	if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionOwnersRoot()); err != nil {
		return marker, err
	}
	if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionMarkerPath(), marker); err != nil {
		return marker, err
	}
	if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
		return marker, err
	}
	return marker, nil
}
func juicefsClosureAdmissionOwnersLocked() ([]juicefsClosureAdmissionOwner, error) {
	root, err := os.Lstat(juicefsClosureAdmissionRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, errors.New("JuiceFS closure admission owners are unreadable")
	}
	if !root.IsDir() || root.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("JuiceFS closure admission owners are malformed")
	}
	dir, err := os.Lstat(juicefsClosureAdmissionOwnersRoot())
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, errors.New("JuiceFS closure admission owners are unreadable")
	}
	if !dir.IsDir() || dir.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("JuiceFS closure admission owners are malformed")
	}
	entries, err := juicefsClosureAdmissionReadRecordsBounded(juicefsClosureAdmissionOwnersRoot())
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, errors.New("JuiceFS closure admission owners are unreadable")
	}
	owners := make([]juicefsClosureAdmissionOwner, 0, len(entries))
	seen := map[string]bool{}
	for _, entry := range entries {
		// Atomic writers leave <owner>.json.<random>.tmp until rename. It is
		// not a record; ignore it before type/JSON validation. Committed .json
		// remains strict and malformed records still fail closed.
		if strings.HasSuffix(entry.Name(), ".tmp") || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 || !entry.Type().IsRegular() {
			return nil, errors.New("JuiceFS closure admission owner is malformed")
		}
		var owner juicefsClosureAdmissionOwner
		if err := juicefsClosureAdmissionReadBoundedJSON(filepath.Join(juicefsClosureAdmissionOwnersRoot(), entry.Name()), &owner); err != nil || validateSharedID("closure admission owner", owner.Owner) != nil || owner.Token == "" || seen[owner.Owner] || entry.Name() != filepath.Base(juicefsClosureAdmissionOwnerPath(owner.Owner)) || (owner.MarkerIncarnation != "" && !juicefsClosureAdmissionValidIncarnation(owner.MarkerIncarnation)) {
			return nil, errors.New("JuiceFS closure admission owner is malformed")
		}
		seen[owner.Owner] = true
		owners = append(owners, owner)
	}
	return owners, nil
}
func juicefsClosureAdmissionValidIncarnation(incarnation string) bool {
	if len(incarnation) != 64 {
		return false
	}
	_, err := hex.DecodeString(incarnation)
	return err == nil
}
func juicefsClosureAdmissionRetirementsLocked() ([]juicefsClosureAdmissionRetirement, error) {
	root, err := os.Lstat(juicefsClosureAdmissionRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, errors.New("JuiceFS closure admission retirements are unreadable")
	}
	if !root.IsDir() || root.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("JuiceFS closure admission retirements are malformed")
	}
	dir, err := os.Lstat(juicefsClosureAdmissionRetirementsRoot())
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, errors.New("JuiceFS closure admission retirements are unreadable")
	}
	if !dir.IsDir() || dir.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("JuiceFS closure admission retirements are malformed")
	}
	entries, err := juicefsClosureAdmissionReadRecordsBounded(juicefsClosureAdmissionRetirementsRoot())
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, errors.New("JuiceFS closure admission retirements are unreadable")
	}
	retirements := make([]juicefsClosureAdmissionRetirement, 0, len(entries))
	seen := map[string]bool{}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".tmp") || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 || !entry.Type().IsRegular() {
			return nil, errors.New("JuiceFS closure admission retirement is malformed")
		}
		var retirement juicefsClosureAdmissionRetirement
		if err := juicefsClosureAdmissionReadBoundedJSON(filepath.Join(juicefsClosureAdmissionRetirementsRoot(), entry.Name()), &retirement); err != nil || validateSharedID("closure admission owner", retirement.Owner) != nil || retirement.Token == "" || retirement.RetiredAt.IsZero() || seen[retirement.Owner] || entry.Name() != filepath.Base(juicefsClosureAdmissionRetirementPath(retirement.Owner)) || !juicefsClosureAdmissionRetirementValid(retirement) {
			return nil, errors.New("JuiceFS closure admission retirement is malformed")
		}
		seen[retirement.Owner] = true
		retirements = append(retirements, retirement)
	}
	return retirements, nil
}
func juicefsClosureAdmissionRecomputeLocked() error {
	marker, exists, _, err := juicefsClosureAdmissionReadMarkerLocked()
	_ = marker
	if err != nil {
		juicefsClosureAdmission.closed = true
		return err
	}
	owners, err := juicefsClosureAdmissionOwnersLocked()
	if err != nil {
		juicefsClosureAdmission.closed = true
		return err
	}
	localUnresolved := false
	for _, unresolved := range juicefsClosureAdmission.unresolved {
		if unresolved.Root == juicefsClosureAdmissionRoot {
			localUnresolved = true
			break
		}
	}
	localOwners, localPending := false, false
	for key := range juicefsClosureAdmission.owners {
		if strings.HasPrefix(key, juicefsClosureAdmissionRoot+"\x00") {
			localOwners = true
			break
		}
	}
	for key := range juicefsClosureAdmission.pending {
		if strings.HasPrefix(key, juicefsClosureAdmissionRoot+"\x00") {
			localPending = true
			break
		}
	}
	juicefsClosureAdmission.closed = exists || len(owners) != 0 || localUnresolved || localOwners || localPending
	return nil
}
func juicefsLoadClosureAdmissionFence() error {
	juicefsClosureAdmission.Lock()
	defer juicefsClosureAdmission.Unlock()
	if juicefsClosureAdmission.initializedRoot == juicefsClosureAdmissionRoot {
		return nil
	}
	if juicefsClosureAdmission.activity != nil && juicefsClosureAdmission.activity[juicefsClosureAdmissionRoot] {
		juicefsClosureAdmission.closed = true
		return errors.New("JuiceFS closure admission initialization followed activity")
	}
	// Do every checked durable read before changing any local contribution.
	// A failed initialization must not erase an in-flight Close when a caller
	// retries startup loading in the same process.
	marker, exists, legacy, err := juicefsClosureAdmissionReadMarkerLocked()
	if err != nil {
		juicefsClosureAdmission.closed = true
		return err
	}
	owners, err := juicefsClosureAdmissionOwnersLocked()
	if err != nil {
		juicefsClosureAdmission.closed = true
		return err
	}
	if !exists && len(owners) != 0 {
		juicefsClosureAdmission.closed = true
		return errors.New("JuiceFS closure admission owners exist without fence marker")
	}
	retirements, err := juicefsClosureAdmissionRetirementsLocked()
	if err != nil {
		juicefsClosureAdmission.closed = true
		return err
	}
	loadedOwners := map[string]juicefsClosureAdmissionContribution{}
	loadedPending := map[string]juicefsClosureAdmissionContribution{}
	legacyMigrationIncarnation := ""
	if legacy {
		for _, owner := range owners {
			if owner.Owner == "legacy" && owner.Token == "legacy-unresolved" {
				continue
			}
			if owner.MarkerIncarnation == "" {
				continue
			}
			if legacyMigrationIncarnation != "" && legacyMigrationIncarnation != owner.MarkerIncarnation {
				juicefsClosureAdmission.closed = true
				return errors.New("JuiceFS closure admission legacy owner migration conflicts")
			}
			legacyMigrationIncarnation = owner.MarkerIncarnation
		}
	}
	for _, owner := range owners {
		legacyUnresolved := owner.Owner == "legacy" && owner.Token == "legacy-unresolved" && owner.MarkerIncarnation == ""
		if (!legacy && owner.MarkerIncarnation != marker.Incarnation && !legacyUnresolved) || (legacy && owner.MarkerIncarnation != "" && owner.MarkerIncarnation != legacyMigrationIncarnation) {
			juicefsClosureAdmission.closed = true
			return errors.New("JuiceFS closure admission owner marker incarnation conflicts")
		}
		if legacyUnresolved {
			continue
		}
		juicefsClosureAdmission.generation++
		incarnation := owner.MarkerIncarnation
		if !legacy {
			incarnation = marker.Incarnation
		} else if incarnation == "" {
			incarnation = legacyMigrationIncarnation
		}
		loadedOwners[juicefsClosureAdmissionContributionKey(owner.Owner)] = juicefsClosureAdmissionContribution{Token: owner.Token, Generation: juicefsClosureAdmission.generation, MarkerIncarnation: incarnation}
	}
	for _, retirement := range retirements {
		if !retirement.Acquired || retirement.CleanupComplete {
			continue
		}
		ownerPresent := false
		for _, owner := range owners {
			if owner.Owner == retirement.Owner && owner.Token == retirement.Token {
				ownerPresent = true
				break
			}
		}
		if ownerPresent {
			continue
		}
		if retirement.Disposition == "" {
			juicefsClosureAdmission.closed = true
			return errors.New("JuiceFS closure admission retirement disposition is unavailable")
		}
		juicefsClosureAdmission.generation++
		loadedPending[juicefsClosureAdmissionContributionKey(retirement.Owner)] = juicefsClosureAdmissionContribution{Token: retirement.Token, Generation: juicefsClosureAdmission.generation, MarkerIncarnation: retirement.MarkerIncarnation}
	}
	// Commit the fresh startup view only after all bounded validation passed.
	prefix := juicefsClosureAdmissionRoot + "\x00"
	for invocation, unresolved := range juicefsClosureAdmission.unresolved {
		if unresolved.Root == juicefsClosureAdmissionRoot {
			delete(juicefsClosureAdmission.unresolved, invocation)
		}
	}
	for key := range juicefsClosureAdmission.owners {
		if strings.HasPrefix(key, prefix) {
			delete(juicefsClosureAdmission.owners, key)
		}
	}
	for key := range juicefsClosureAdmission.pending {
		if strings.HasPrefix(key, prefix) {
			delete(juicefsClosureAdmission.pending, key)
		}
	}
	if len(loadedOwners) != 0 {
		if juicefsClosureAdmission.owners == nil {
			juicefsClosureAdmission.owners = map[string]juicefsClosureAdmissionContribution{}
		}
		for key, contribution := range loadedOwners {
			juicefsClosureAdmission.owners[key] = contribution
		}
	}
	if len(loadedPending) != 0 {
		if juicefsClosureAdmission.pending == nil {
			juicefsClosureAdmission.pending = map[string]juicefsClosureAdmissionContribution{}
		}
		for key, contribution := range loadedPending {
			juicefsClosureAdmission.pending[key] = contribution
		}
	}
	juicefsClosureAdmission.retirementUncertain = nil
	juicefsClosureAdmission.closed = exists || len(owners) != 0 || len(loadedPending) != 0
	juicefsClosureAdmission.initializedRoot = juicefsClosureAdmissionRoot
	return nil
}
func juicefsClosureAdmissionBegin() (func(), error) {
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmissionMarkActivityLocked()
	if juicefsClosureAdmission.closed {
		juicefsClosureAdmission.Unlock()
		return nil, errors.New("JuiceFS transport closure admission fence is active")
	}
	juicefsClosureAdmission.active++
	juicefsClosureAdmission.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			juicefsClosureAdmission.Lock()
			juicefsClosureAdmission.active--
			juicefsClosureAdmission.changed.Broadcast()
			juicefsClosureAdmission.Unlock()
		})
	}, nil
}

func juicefsClosureAdmissionIsClosed() bool {
	juicefsClosureAdmission.Lock()
	defer juicefsClosureAdmission.Unlock()
	return juicefsClosureAdmission.closed
}

func juicefsCloseClosureAdmissionFence() error {
	return juicefsCloseClosureAdmissionOwner("legacy", "legacy")
}
func juicefsCloseClosureAdmissionOwner(owner, token string) error {
	if validateSharedID("closure admission owner", owner) != nil || token == "" {
		return errors.New("invalid JuiceFS closure admission owner")
	}
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmissionMarkActivityLocked()
	// A cancellation retirement is checked before changing memory or creating
	// any durable admission state. It permanently blocks a delayed prove from
	// recreating its own owner, even with a different token after restart.
	if _, retired, err := juicefsClosureAdmissionReadRetirementLocked(owner); err != nil {
		juicefsClosureAdmission.Unlock()
		return err
	} else if retired {
		juicefsClosureAdmission.Unlock()
		return errors.New("JuiceFS closure admission owner was cancelled")
	}
	// A failed Close contributes a distinct in-memory fence.  It cannot be
	// consumed by a cancellation or release for another (or older) owner.
	generation := juicefsClosureAdmissionBeginCloseContributionLocked(owner, token)
	if juicefsClosureAdmissionAfterMemoryClose != nil {
		juicefsClosureAdmissionAfterMemoryClose()
	}
	if err := os.MkdirAll(juicefsClosureAdmissionOwnersRoot(), 0700); err != nil {
		juicefsClosureAdmission.Unlock()
		return err
	}
	entries, entriesErr := juicefsClosureAdmissionOwnersLocked()
	if entriesErr != nil {
		juicefsClosureAdmission.Unlock()
		return entriesErr
	}
	ownerPresent := false
	for _, entry := range entries {
		if entry.Owner == owner {
			ownerPresent = true
			break
		}
	}
	if len(entries) == 0 {
		if _, exists, legacy, markerErr := juicefsClosureAdmissionReadMarkerLocked(); markerErr == nil && exists && legacy {
			if err := juicefsClosureAdmissionReserveRecordLocked(juicefsClosureAdmissionOwnersRoot(), juicefsClosureAdmissionOwnerPath("legacy"), 1); err != nil {
				juicefsClosureAdmission.Unlock()
				return err
			}
			if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionOwnerPath("legacy"), juicefsClosureAdmissionOwner{Owner: "legacy", Token: "legacy-unresolved"}); err != nil {
				juicefsClosureAdmission.Unlock()
				return err
			}
		}
	}
	if !ownerPresent {
		if err := juicefsClosureAdmissionReserveRecordLocked(juicefsClosureAdmissionOwnersRoot(), juicefsClosureAdmissionOwnerPath(owner), 1); err != nil {
			juicefsClosureAdmission.Unlock()
			return err
		}
	}
	if current, err := juicefsClosureAdmissionReadOwner(owner); err == nil {
		if current.Token != token {
			juicefsClosureAdmission.Unlock()
			return errors.New("JuiceFS closure admission owner conflicts")
		}
	} else {
		if _, statErr := os.Lstat(juicefsClosureAdmissionOwnerPath(owner)); statErr == nil {
			juicefsClosureAdmission.Unlock()
			return errors.New("JuiceFS closure admission owner is malformed")
		} else if !os.IsNotExist(statErr) {
			juicefsClosureAdmission.Unlock()
			return statErr
		}
		if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionOwnerPath(owner), juicefsClosureAdmissionOwner{Owner: owner, Token: token}); err != nil {
			juicefsClosureAdmission.Unlock()
			return err
		}
	}
	marker, exists, legacy, err := juicefsClosureAdmissionReadMarkerLocked()
	if err != nil {
		juicefsClosureAdmission.Unlock()
		return err
	}
	if !exists {
		marker, err = juicefsClosureAdmissionNewMarker()
		if err == nil {
			err = juicefsClosureAdmissionWriteMarkerLocked(marker)
		}
	} else if legacy {
		// A checked owner now attributes the old epoch, so it can receive a
		// durable incarnation before any later release tries to remove it.
		marker, err = juicefsClosureAdmissionUpgradeLegacyMarkerLocked()
	}
	if err != nil {
		juicefsClosureAdmission.Unlock()
		return err
	}
	current, err := juicefsClosureAdmissionReadOwner(owner)
	if err != nil || current.Token != token {
		juicefsClosureAdmission.Unlock()
		return errors.New("JuiceFS closure admission owner is unavailable")
	}
	if current.MarkerIncarnation != "" && current.MarkerIncarnation != marker.Incarnation {
		juicefsClosureAdmission.Unlock()
		return errors.New("JuiceFS closure admission owner marker incarnation conflicts")
	}
	current.MarkerIncarnation = marker.Incarnation
	if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionOwnerPath(owner), current); err != nil {
		juicefsClosureAdmission.Unlock()
		return err
	}
	if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
		juicefsClosureAdmission.Unlock()
		return err
	}
	juicefsClosureAdmissionAttributeCloseToOwnerLocked(owner, token, marker.Incarnation, generation)
	juicefsClosureAdmission.Unlock()
	deadline := time.Now().Add(juicefsClosureAdmissionDrainDeadline)
	juicefsClosureAdmission.Lock()
	defer juicefsClosureAdmission.Unlock()
	for juicefsClosureAdmission.active > 0 {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return errors.New("JuiceFS closure admission drain timed out")
		}
		timer := time.AfterFunc(remaining, func() {
			juicefsClosureAdmission.Lock()
			juicefsClosureAdmission.changed.Broadcast()
			juicefsClosureAdmission.Unlock()
		})
		juicefsClosureAdmission.changed.Wait()
		timer.Stop()
	}
	return nil
}

// juicefsRetireClosureAdmissionOwner durably records cancellation before it
// clears exactly the owner that cancellation observed.  It intentionally does
// not share generic released-owner state: unowned/legacy fences remain closed.
func juicefsRetireClosureAdmissionOwner(owner, token string) error {
	if validateSharedID("closure admission owner", owner) != nil || token == "" {
		return errors.New("invalid JuiceFS closure admission owner")
	}
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmissionMarkActivityLocked()
	defer juicefsClosureAdmission.Unlock()
	r, retired, err := juicefsClosureAdmissionReadRetirementLocked(owner)
	if err != nil {
		return err
	}
	if retired && r.Token != token {
		return errors.New("JuiceFS closure admission retirement conflicts")
	}
	// Completed cleanup is terminal even though its acquisition owner was
	// deliberately removed.  Replays only repeat the completion barriers;
	// they never require that removed owner to be rediscovered.
	if retired && r.CleanupComplete {
		if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionRetirementPath(owner), r); err != nil {
			juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
			return err
		}
		if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
			juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
			return err
		}
		juicefsClosureAdmissionFinishOwnCancellationContributionLocked(owner, token)
		juicefsClosureAdmissionClearRetirementUncertainLocked(owner)
		return juicefsClosureAdmissionRecomputeLocked()
	}
	acquired, err := juicefsClosureAdmissionOwnerStateLocked(owner, token)
	if err != nil {
		return err
	}
	if !retired {
		r = juicefsClosureAdmissionRetirement{Owner: owner, Token: token, Acquired: acquired, RetiredAt: time.Now().UTC()}
		if !acquired {
			r.Disposition = juicefsClosureAdmissionNeverAcquired
		}
	}
	if r.Acquired {
		if err := juicefsClosureAdmissionMarkCancellationPendingLocked(owner, token); err != nil {
			return err
		}
	}
	if !r.Acquired {
		r.Disposition = juicefsClosureAdmissionNeverAcquired
		r.CleanupComplete = true
		if !retired {
			if err := juicefsClosureAdmissionReserveRecordLocked(juicefsClosureAdmissionRetirementsRoot(), juicefsClosureAdmissionRetirementPath(owner), 1); err != nil {
				juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
				return err
			}
		}
		if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionRetirementPath(owner), r); err != nil {
			juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
			return err
		}
		if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
			juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
			return err
		}
		juicefsClosureAdmissionClearRetirementUncertainLocked(owner)
		return juicefsClosureAdmissionRecomputeLocked()
	}
	if juicefsClosureAdmission.pins != nil && juicefsClosureAdmission.pins[owner] > 0 {
		juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
		return errors.New("JuiceFS closure admission owner is pinned")
	}
	marker, exists, legacy, err := juicefsClosureAdmissionReadMarkerLocked()
	if err != nil || (!exists && (acquired || r.Disposition != juicefsClosureAdmissionRemoveMarker)) {
		juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
		return errors.New("JuiceFS closure admission marker is unavailable")
	}
	if legacy && acquired {
		marker, err = juicefsClosureAdmissionUpgradeLegacyMarkerLocked()
		if err != nil {
			juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
			return err
		}
	}
	owners, err := juicefsClosureAdmissionOwnersLocked()
	if err != nil {
		juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
		return err
	}
	if acquired {
		others := 0
		for _, current := range owners {
			if current.Owner == owner && current.MarkerIncarnation != marker.Incarnation {
				juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
				return errors.New("JuiceFS closure admission owner marker incarnation conflicts")
			}
			if current.Owner != owner {
				others++
			}
		}
		if others == 0 {
			r.Disposition, r.MarkerIncarnation = juicefsClosureAdmissionRemoveMarker, marker.Incarnation
		} else {
			r.Disposition, r.MarkerIncarnation = juicefsClosureAdmissionRemoveOwner, ""
		}
	} else if r.Disposition == "" {
		// A legacy incomplete record without its owner cannot be upgraded into
		// authority to delete whichever marker happens to be present now.
		return errors.New("JuiceFS closure admission retirement disposition is unavailable")
	}
	if !retired {
		if err := juicefsClosureAdmissionReserveRecordLocked(juicefsClosureAdmissionRetirementsRoot(), juicefsClosureAdmissionRetirementPath(owner), 1); err != nil {
			juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
			return err
		}
	}
	if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionRetirementPath(owner), r); err != nil {
		juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
		return err
	}
	if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
		juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
		return err
	}
	if acquired {
		if err := juicefsClosureAdmissionRemove(juicefsClosureAdmissionOwnerPath(owner)); err != nil {
			juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
			return err
		}
	}
	if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionOwnersRoot()); err != nil {
		juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
		return err
	}
	owners, err = juicefsClosureAdmissionOwnersLocked()
	if err != nil {
		juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
		return err
	}
	if r.Disposition == juicefsClosureAdmissionRemoveMarker && len(owners) == 0 {
		current, present, _, markerErr := juicefsClosureAdmissionReadMarkerLocked()
		if markerErr != nil {
			juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
			return markerErr
		}
		if present && current.Incarnation == r.MarkerIncarnation {
			if err := juicefsClosureAdmissionRemove(juicefsClosureAdmissionMarkerPath()); err != nil && !os.IsNotExist(err) {
				juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
				return err
			}
		}
		if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
			juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
			return err
		}
	}
	r.CleanupComplete = true
	if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionRetirementPath(owner), r); err != nil {
		juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
		return err
	}
	if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
		juicefsClosureAdmissionMarkRetirementUncertainLocked(owner)
		return err
	}
	juicefsClosureAdmissionFinishOwnCancellationContributionLocked(owner, token)
	juicefsClosureAdmissionClearRetirementUncertainLocked(owner)
	return juicefsClosureAdmissionRecomputeLocked()
}

func juicefsClosureAdmissionCancellationCleanupPending(owner, token string) (bool, error) {
	juicefsClosureAdmission.Lock()
	defer juicefsClosureAdmission.Unlock()
	r, retired, err := juicefsClosureAdmissionReadRetirementLocked(owner)
	if err != nil || (retired && r.Token != token) {
		return false, errors.New("JuiceFS closure admission cancellation retirement is unavailable")
	}
	// A durable cancelled tombstone may precede retirement (or its directory
	// barrier) after a reported write error. It is cancelled and non-authority,
	// with cleanup explicitly pending; corrupt/unreadable records still fail.
	if !retired {
		return true, nil
	}
	if juicefsClosureAdmission.retirementUncertain != nil && juicefsClosureAdmission.retirementUncertain[juicefsClosureAdmissionRetirementUncertainKey(owner)] {
		return true, nil
	}
	if !r.CleanupComplete {
		return true, nil
	}
	// Completion belongs only to this exact cancelled owner. A later marker,
	// owner, pin, or in-memory fence is unrelated state and must neither make
	// this cancellation pending nor authorize it to clean that state up.
	return false, nil
}
func juicefsClosureAdmissionPin(owner, token string) (func(), error) {
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmissionMarkActivityLocked()
	defer juicefsClosureAdmission.Unlock()
	current, err := juicefsClosureAdmissionReadOwner(owner)
	if err != nil || current.Token != token || !juicefsClosureAdmission.closed {
		return nil, errors.New("JuiceFS closure admission owner is not held")
	}
	if juicefsClosureAdmission.pins == nil {
		juicefsClosureAdmission.pins = map[string]int{}
	}
	juicefsClosureAdmission.pins[owner]++
	var once sync.Once
	return func() {
		once.Do(func() {
			juicefsClosureAdmission.Lock()
			juicefsClosureAdmission.pins[owner]--
			juicefsClosureAdmission.changed.Broadcast()
			juicefsClosureAdmission.Unlock()
		})
	}, nil
}
func juicefsReleaseClosureAdmissionOwner(owner, token string) error {
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmissionMarkActivityLocked()
	defer juicefsClosureAdmission.Unlock()
	if validateSharedID("closure admission owner", owner) != nil || token == "" {
		return errors.New("invalid JuiceFS closure admission owner")
	}
	if juicefsClosureAdmission.pins != nil && juicefsClosureAdmission.pins[owner] > 0 {
		return errors.New("JuiceFS closure admission owner is pinned")
	}
	current, err := juicefsClosureAdmissionReadOwner(owner)
	var released juicefsClosureAdmissionReleasedOwner
	if err == nil && current.Token != token {
		return errors.New("JuiceFS closure admission release conflicts")
	}
	if err == nil {
		marker, exists, legacy, markerErr := juicefsClosureAdmissionReadMarkerLocked()
		if markerErr != nil || !exists {
			return errors.New("JuiceFS closure admission release marker is unavailable")
		}
		if legacy {
			marker, markerErr = juicefsClosureAdmissionUpgradeLegacyMarkerLocked()
			if markerErr != nil {
				return markerErr
			}
			current, markerErr = juicefsClosureAdmissionReadOwner(owner)
			if markerErr != nil || current.Token != token {
				return errors.New("JuiceFS closure admission release owner is unavailable")
			}
		}
		if current.MarkerIncarnation != marker.Incarnation {
			return errors.New("JuiceFS closure admission release marker incarnation conflicts")
		}
		owners, ownersErr := juicefsClosureAdmissionOwnersLocked()
		if ownersErr != nil {
			return ownersErr
		}
		released = juicefsClosureAdmissionReleasedOwner{Owner: owner, Token: token, CleanupComplete: false}
		if len(owners) == 1 {
			released.Disposition, released.MarkerIncarnation = juicefsClosureAdmissionRemoveMarker, marker.Incarnation
		} else {
			released.Disposition = juicefsClosureAdmissionRemoveOwner
		}
		if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionReleasedPath(owner), released); err != nil {
			return err
		}
		if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
			return err
		}
		if err := juicefsClosureAdmissionRemove(juicefsClosureAdmissionOwnerPath(owner)); err != nil {
			return err
		}
	} else {
		if released, err = juicefsClosureAdmissionReadReleasedOwnerLocked(owner); err != nil || released.Token != token {
			return errors.New("JuiceFS closure admission release conflicts")
		}
		if released.Disposition == "" {
			// Legacy released-owner bytes remain readable history, but without an
			// epoch claim cannot remove an absent owner's current marker.  The
			// already-clean legacy replay remains an idempotent no-op.
			_, exists, _, markerErr := juicefsClosureAdmissionReadMarkerLocked()
			if markerErr != nil || exists {
				return errors.New("JuiceFS closure admission release conflicts")
			}
			owners, ownersErr := juicefsClosureAdmissionOwnersLocked()
			if ownersErr != nil || len(owners) != 0 {
				return errors.New("JuiceFS closure admission release conflicts")
			}
			return juicefsClosureAdmissionRecomputeLocked()
		}
	}
	if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionOwnersRoot()); err != nil {
		return err
	}
	owners, err := juicefsClosureAdmissionOwnersLocked()
	if err != nil {
		return err
	}
	if released.Disposition == juicefsClosureAdmissionRemoveMarker && len(owners) == 0 {
		marker, exists, _, markerErr := juicefsClosureAdmissionReadMarkerLocked()
		if markerErr != nil {
			return markerErr
		}
		if exists && marker.Incarnation == released.MarkerIncarnation {
			if err := juicefsClosureAdmissionRemove(juicefsClosureAdmissionMarkerPath()); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
		if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
			return err
		}
	}
	released.CleanupComplete = true
	if err := juicefsClosureAdmissionWriteJSON(juicefsClosureAdmissionReleasedPath(owner), released); err != nil {
		return err
	}
	if err := juicefsClosureAdmissionSync(juicefsClosureAdmissionRoot); err != nil {
		return err
	}
	juicefsClosureAdmissionFinishOwnCancellationContributionLocked(owner, token)
	return juicefsClosureAdmissionRecomputeLocked()
}
