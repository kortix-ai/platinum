package main

// The 2026-07-21 storm bound is written down as arithmetic, in prose, in two
// places in buildio.go:
//
//	"archiveGate(2) + heavyOpsGate(2) + buildGate(2) = 6"
//
// Prose does not compile. A capacity can be retuned — heavyOpsGate was reshaped
// on 2026-08-09, cloneGate on 2026-08-12 — and the sentence that justifies the
// whole design keeps asserting the old number, so the next person sizing a gate
// reasons from a total that was true in July.
//
// That is not hypothetical, it is what happened on 2026-08-13: the budget was
// read as EXCLUDING backups ("backups are NIC byte-movers and are absent from
// that sum"), and a fix was proposed to add them. Backups were never absent —
// archiveGate is the shared archive+backup gate, so they are the first term.
// The sentence was right and the reading was wrong, which is exactly the failure
// mode a machine-checked restatement removes.
//
// So: every stated budget must equal the capacities the process actually runs
// with. Any retune fails here until its sentence is restated.

import (
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// The prose is wrapped across comment lines, so join the file into one line
// with comment markers stripped before matching.
var stormBudgetRe = regexp.MustCompile(
	`archiveGate\((\d+)\) \+ heavyOpsGate\((\d+)\) \+ buildGate\((\d+)\) = (\d+)`)

func TestStormBudgetProseMatchesRealCapacities(t *testing.T) {
	b, err := os.ReadFile("buildio.go")
	if err != nil {
		t.Fatal(err)
	}
	var flat strings.Builder
	for _, line := range strings.Split(string(b), "\n") {
		s := strings.TrimSpace(line)
		if !strings.HasPrefix(s, "//") {
			continue
		}
		flat.WriteString(strings.TrimSpace(strings.TrimPrefix(s, "//")))
		flat.WriteByte(' ')
	}
	found := stormBudgetRe.FindAllStringSubmatch(flat.String(), -1)
	if len(found) == 0 {
		t.Fatal("the 2026-07-21 storm budget is no longer stated anywhere in buildio.go — " +
			"it is the justification for every gate capacity in this file; do not delete it, restate it")
	}
	// What the process ACTUALLY enforces.
	realArchive := cap(archiveGate)
	realHeavy := heavyOpsGate.cap
	// buildGate's width is derived from the host (buildSlotsFor), so the budget
	// states its CEILING: the most any host can run. This host's width must sit
	// inside it, or the budget is not a bound at all.
	realBuild := buildSlotCeiling
	if w := cap(buildGate); w < buildSlotFloor || w > buildSlotCeiling {
		t.Errorf("buildGate is %d wide on this host, outside [%d, %d] — the budget's build term does not bound it",
			w, buildSlotFloor, buildSlotCeiling)
	}
	realTotal := realArchive + realHeavy + realBuild

	for _, m := range found {
		claim := func(i int) int { n, _ := strconv.Atoi(m[i]); return n }
		a, h, bl, total := claim(1), claim(2), claim(3), claim(4)
		if a != realArchive {
			t.Errorf("prose says archiveGate(%d), real capacity is %d", a, realArchive)
		}
		if h != realHeavy {
			t.Errorf("prose says heavyOpsGate(%d), real capacity is %d", h, realHeavy)
		}
		if bl != realBuild {
			t.Errorf("prose says buildGate(%d), the build width ceiling is %d", bl, realBuild)
		}
		if a+h+bl != total {
			t.Errorf("prose does not even add up: %d + %d + %d = %d, stated %d", a, h, bl, a+h+bl, total)
		}
		if total != realTotal {
			t.Errorf("stated total NIC byte-movers is %d, the host really allows %d — "+
				"a gate was retuned without restating the budget it is justified by", total, realTotal)
		}
	}
	t.Logf("storm budget verified against live capacities: archiveGate(%d) + heavyOpsGate(%d) + buildGate(%d) = %d, %d statement(s) checked",
		realArchive, realHeavy, realBuild, realTotal, len(found))
}

// Backups are the heaviest byte-mover on the host and they are counted, because
// archiveGate is the shared archive+backup gate. If someone gives backups their
// own gate, the total goes up and the budget MUST say so — this pins the reason
// archiveGate's own comment names both operations.
func TestArchiveGateStillCoversBackupsToo(t *testing.T) {
	b, err := os.ReadFile("buildio.go")
	if err != nil {
		t.Fatal(err)
	}
	i := strings.Index(string(b), "var archiveGate")
	if i < 0 {
		t.Fatal("archiveGate is gone")
	}
	start := i - 2000
	if start < 0 {
		start = 0
	}
	doc := string(b)[start:i]
	for _, want := range []string{"archive", "backup"} {
		if !strings.Contains(strings.ToLower(doc), want) {
			t.Fatalf("archiveGate's contract no longer mentions %q — if backups moved to "+
				"another gate the storm budget above is now wrong by 2", want)
		}
	}
}
