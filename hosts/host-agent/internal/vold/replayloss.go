package vold

import (
	"fmt"
	"log"
)

// ReplayLossCode classifies a mount whose last commit was made without a
// guest freeze and lost the guest's fast commits: ext4 journals an fsync as
// a fast commit, the host's journal replay applies only full commits, so the
// changes fsynced since the guest's last full commit (every few seconds) are
// missing from that commit.
const ReplayLossCode = "fast_commits_lost"

func replayLossMsg(commitID string) string {
	return fmt.Sprintf("%s: degraded: commit %s was saved without pausing the guest, and the changes it fsynced in the last seconds before it are missing from it (ext4 fast commits are not replayed); a commit taken while the guest answers saves them", ReplayLossCode, commitID)
}

// noteReplayLoss keeps the mount's report naming the last commit that lost
// fast commits, until one of its later commits does not.
func (m *Mount) noteReplayLoss(e *epoch) {
	if !e.fcLost {
		if m.fcLost.Swap(nil) != nil {
			log.Printf("[vold] %s commit %s keeps the guest's fsynced changes again", m.key(), e.commitID)
		}
		return
	}
	id := e.commitID
	if prev := m.fcLost.Swap(&id); prev == nil || *prev != id {
		log.Printf("[vold] %s %s", m.key(), replayLossMsg(id))
	}
}
