package main

import (
	"context"
	"errors"
	"strings"
	"time"
)

var juicefsQuotaRemovalCommand = juicefsCommand

// JuiceFS v1.4.1 resolves a quota --path before reading its inode-keyed quota.
// Its quota list command instead loads metadata directly, including pathless
// quota records as inode:<id>. A path ENOENT is therefore not quota absence.
// A legacy deleted directory has no retained inode with which to attribute an
// orphan, so any such row is uncertainty; never guess which record to delete.
func juicefsQuotaMetadataAbsence(c juicefsConfig, canonicalPath string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	out, err := juicefsQuotaRemovalCommand(ctx, c, "quota", "list", c.MetaURL)
	if err != nil {
		return juicefsPostEffectUncertain("quota metadata inventory", err)
	}
	return juicefsQuotaMetadataAbsenceOutput(out, canonicalPath)
}

func juicefsQuotaMetadataAbsenceOutput(out []byte, canonicalPath string) error {
	if len(out) > 16<<20 {
		return juicefsPostEffectUncertain("quota metadata inventory", errors.New("quota inventory is too large to prove"))
	}
	trimmed := strings.TrimSpace(string(out))
	// The official CLI emits no stdout when its successful metadata load has
	// no quotas. juicefsCommand keeps stderr separate from this payload.
	if trimmed == "" {
		return nil
	}
	header, rows, borders := false, 0, 0
	lastBorder := false
	for _, line := range strings.Split(trimmed, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "+") && strings.HasSuffix(line, "+") && strings.Trim(line, "+-") == "" {
			borders++
			lastBorder = true
			continue
		}
		lastBorder = false
		parts := strings.Split(line, "|")
		if len(parts) != 9 || parts[0] != "" || parts[8] != "" {
			return juicefsPostEffectUncertain("quota metadata inventory", errors.New("quota inventory is malformed"))
		}
		for i := range parts {
			parts[i] = strings.TrimSpace(parts[i])
		}
		if !header {
			if borders != 1 || parts[1] != "Path/ID" || parts[2] != "Size" || parts[3] != "Used" || parts[4] != "Use%" || parts[5] != "Inodes" || parts[6] != "IUsed" || parts[7] != "IUse%" {
				return juicefsPostEffectUncertain("quota metadata inventory", errors.New("quota inventory schema is unknown"))
			}
			header = true
			continue
		}
		key := parts[1]
		if strings.HasPrefix(key, "inode:") {
			return juicefsPostEffectUncertain("quota metadata inventory", errors.New("unattributed orphan quota remains"))
		}
		if !strings.HasPrefix(key, "/") && !strings.HasPrefix(key, "uid:") && !strings.HasPrefix(key, "gid:") {
			return juicefsPostEffectUncertain("quota metadata inventory", errors.New("quota inventory identity is unknown"))
		}
		if key == canonicalPath || strings.HasPrefix(key, canonicalPath+"/") {
			return juicefsPostEffectUncertain("quota metadata inventory", errors.New("deleted directory quota remains"))
		}
		rows++
	}
	if !header || rows == 0 || borders < 3 || !lastBorder {
		return juicefsPostEffectUncertain("quota metadata inventory", errors.New("quota inventory is incomplete"))
	}
	return nil
}
