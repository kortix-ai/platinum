package l2iso

// VLAN-tagged frames walked past anti-spoof. Every address rule starts by
// matching its EtherType, and nft reads `ether type` as the frame carries it:
// 0x8100 for an 802.1Q frame, even a bare VLAN-0 priority tag, so a tagged
// frame matched none of them and only the MAC rule applied. On a Dev and a
// prod host (2026-11-16) an ICMP echo to 10.42.0.1 from a forged
// 10.42.255.254 drew one ARP who-has per packet with a VLAN-0 tag, and none
// untagged: the tagged one reached the host's IP stack.
//
// The rule text is spelled out here rather than built from this package's
// names, so these tests read the same against an agent without the rule.

import (
	"regexp"
	"strings"
	"testing"
)

const etherTypeAllowlist = `iifname "pt-*" ether type != { ip, arp, ip6 } counter name c_spoof_etype`

func TestAntispoofDropsEveryOtherEtherTypeFirst(t *testing.T) {
	for _, tc := range []struct {
		mode Mode
		then string // what follows the counter
	}{{ModeEnforce, " drop comment "}, {ModeAudit, " comment "}} {
		rules := AntispoofRules(tc.mode)
		if !strings.HasPrefix(rules[0], etherTypeAllowlist+tc.then) {
			t.Fatalf("%s: the first anti-spoof rule must drop (audit: count) every frame that is not IPv4, ARP or IPv6, "+
				"or a VLAN-tagged frame skips every address rule:\n%q", tc.mode, rules[0])
		}
		for _, r := range rules[1:] {
			if strings.Contains(r, "c_spoof_etype") {
				t.Fatalf("%s: the EtherType allowlist appears twice: %q", tc.mode, r)
			}
		}
		// One transaction: the chain is never armed without the allowlist
		// ahead of the rest, and the counter it names exists in it.
		script := AntispoofScript(tc.mode)
		decl := strings.Index(script, "add counter bridge pt_l2_v1 c_spoof_etype\n")
		rule := strings.Index(script, "add rule bridge pt_l2_v1 antispoof "+etherTypeAllowlist)
		if decl < 0 || rule < 0 || decl > rule || rule != strings.Index(script, "add rule") {
			t.Fatalf("%s: want the counter declared, then the allowlist as the first rule:\n%s", tc.mode, script)
		}
	}
}

// An address rule reading an EtherType the allowlist drops would never see a
// frame: a new rule for another EtherType has to widen the allowlist with it.
func TestAntispoofAllowlistCoversEveryEtherTypeTheRulesRead(t *testing.T) {
	allowed := map[string]bool{"ip": true, "arp": true, "ip6": true}
	re := regexp.MustCompile(`ether type (\w+)`)
	for _, r := range AntispoofRules(ModeEnforce)[1:] {
		for _, m := range re.FindAllStringSubmatch(r, -1) {
			if !allowed[m[1]] {
				t.Fatalf("rule reads ether type %s, which the allowlist drops: %q", m[1], r)
			}
		}
	}
}
