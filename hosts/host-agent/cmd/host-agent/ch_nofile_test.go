package main

import "testing"

func TestCHNofilePlanRaisesBothLimitsAndNeverLowers(t *testing.T) {
	cases := []struct {
		name             string
		soft, hard, want uint64
		wantSoft         uint64
		wantHard         uint64
		change           bool
	}{
		// The prod CH: systemd's default soft limit, its default hard limit.
		{"systemd default", 1024, 524288, 1 << 20, 1 << 20, 1 << 20, true},
		{"soft only low", 1024, 1 << 21, 1 << 20, 1 << 20, 1 << 21, true},
		{"already there", 1 << 20, 1 << 20, 1 << 20, 1 << 20, 1 << 20, false},
		{"above want stays", 1 << 22, 1 << 22, 1 << 20, 1 << 22, 1 << 22, false},
		{"infinity hard", 1024, ^uint64(0), 1 << 20, 1 << 20, ^uint64(0), true},
	}
	for _, c := range cases {
		s, h, ch := chNofilePlan(c.soft, c.hard, c.want)
		if s != c.wantSoft || h != c.wantHard || ch != c.change {
			t.Errorf("%s: chNofilePlan(%d, %d, %d) = %d, %d, %v; want %d, %d, %v",
				c.name, c.soft, c.hard, c.want, s, h, ch, c.wantSoft, c.wantHard, c.change)
		}
	}
}

func TestCHFDUnderPressure(t *testing.T) {
	cases := []struct {
		open int
		soft uint64
		want bool
	}{
		{1024, 1024, true}, // main2 on 2026-11-02: every descriptor in use
		{820, 1024, true},
		{818, 1024, false},
		{186, 1024, false}, // a healthy 4 vCPU dev CH
		{900, 1 << 20, false},
		{10, 0, false}, // unknown limit
		{0, 1024, false},
	}
	for _, c := range cases {
		if got := chFDUnderPressure(c.open, c.soft); got != c.want {
			t.Errorf("chFDUnderPressure(%d, %d) = %v, want %v", c.open, c.soft, got, c.want)
		}
	}
}
