package l2iso

// VerifyAntispoof decides whether ensureAntispoof re-applies the chain and
// whether it reports anti-spoof armed. It used to be a rule count, which a
// chain an older agent armed (no EtherType allowlist) passed whenever the
// count matched.

import (
	"fmt"
	"strings"
	"testing"
)

// antispoofRuleJSON is one anti-spoof rule as `nft -j list table` echoes it.
// The verifier reads only the chain, the comment and the verdict, so the
// match expressions are left out.
func antispoofRuleJSON(comment string, drop bool) string {
	c := ""
	if comment != "" {
		c = fmt.Sprintf(`"comment":%q,`, comment)
	}
	verdict := ""
	if drop {
		verdict = `,{"drop":null}`
	}
	return fmt.Sprintf(` {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof",%s"expr":[{"counter":"c"}%s]}}`, c, verdict)
}

// antispoofDoc is the healthy bridge table with these anti-spoof rules.
func antispoofDoc(t *testing.T, rules ...string) *Doc {
	t.Helper()
	body := goodBridgeHead + bridgePeerAcceptRule + ",\n" + bridgeDropRule
	for _, r := range rules {
		body += ",\n" + r
	}
	return mustParse(t, body+"\n]}")
}

// armed is the chain AntispoofScript(mode) leaves: the tagged allowlist first.
func armed(mode Mode) []string {
	drop := mode == ModeEnforce
	out := []string{antispoofRuleJSON(EtherTypeTag(mode), drop)}
	for range AntispoofRules(mode)[1:] {
		out = append(out, antispoofRuleJSON("", drop))
	}
	return out
}

func TestVerifyAntispoofAcceptsTheArmedChain(t *testing.T) {
	for _, mode := range []Mode{ModeEnforce, ModeAudit} {
		if err := VerifyAntispoof(antispoofDoc(t, armed(mode)...), mode); err != nil {
			t.Fatalf("%s: the chain AntispoofScript programs must verify: %v", mode, err)
		}
	}
}

func TestVerifyAntispoofRequiresTheEtherTypeAllowlistFirst(t *testing.T) {
	enforce := armed(ModeEnforce)
	plain := antispoofRuleJSON("", true)
	for _, tc := range []struct {
		name  string
		rules []string
		want  string
	}{
		{"disarmed (empty)", nil, "holds 0 rules"},
		{"no allowlist", enforce[1:], "holds 6 rules"},
		{"an older agent's chain, without the exempt-port accept", append([]string{enforce[0]}, enforce[2:]...), "holds 6 rules"},
		{"six rules, none of them the allowlist", append([]string{plain}, enforce[1:]...), "EtherType allowlist"},
		{"the allowlist second", append([]string{plain, enforce[0]}, enforce[2:]...), "not the first rule"},
		{"the allowlist twice", append([]string{enforce[0], enforce[0]}, enforce[2:]...), "EtherType allowlist"},
		{"the audit allowlist on an enforcing host", armed(ModeAudit), "EtherType allowlist"},
		{"the allowlist without its drop", append([]string{antispoofRuleJSON(EtherTypeTag(ModeEnforce), false)}, enforce[1:]...), "does not drop"},
	} {
		err := VerifyAntispoof(antispoofDoc(t, tc.rules...), ModeEnforce)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s: VerifyAntispoof = %v, want an error containing %q", tc.name, err, tc.want)
		}
	}
}

// The tag is a hash of the rule's text, so a chain programmed for one mode
// never verifies for the other, and a later change to the rule re-arms.
func TestEtherTypeTagFollowsTheRule(t *testing.T) {
	if EtherTypeTag(ModeEnforce) == EtherTypeTag(ModeAudit) {
		t.Fatal("the two modes' allowlists must carry different tags")
	}
	for _, mode := range []Mode{ModeEnforce, ModeAudit} {
		if r := AntispoofRules(mode)[0]; !strings.HasSuffix(r, ` comment "`+EtherTypeTag(mode)+`"`) {
			t.Fatalf("%s: the allowlist does not carry its tag: %q", mode, r)
		}
	}
}
