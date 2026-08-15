package buildsafe

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

type GitTarget struct {
	URL      *url.URL
	Host     string
	PinnedIP string
}

type LookupIP func(context.Context, string) ([]net.IPAddr, error)

var defaultGitHosts = map[string]struct{}{
	"bitbucket.org": {},
	"github.com":    {},
	"gitlab.com":    {},
}

func ValidateGitURL(ctx context.Context, raw string, extraHosts []string, lookup LookupIP) (GitTarget, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return GitTarget{}, fmt.Errorf("parse git URL: %w", err)
	}
	if u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.RawQuery != "" {
		return GitTarget{}, errors.New("git URL must be credential-free HTTPS without a query or fragment")
	}
	if u.Port() != "" {
		return GitTarget{}, errors.New("git URL must use the default HTTPS port")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	allowed := make(map[string]struct{}, len(defaultGitHosts)+len(extraHosts))
	for name := range defaultGitHosts {
		allowed[name] = struct{}{}
	}
	for _, name := range extraHosts {
		name = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(name), "."))
		if name != "" {
			allowed[name] = struct{}{}
		}
	}
	if _, ok := allowed[host]; !ok {
		return GitTarget{}, fmt.Errorf("git host %q is not allowlisted", host)
	}
	if lookup == nil {
		lookup = net.DefaultResolver.LookupIPAddr
	}
	resolveCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addresses, err := lookup(resolveCtx, host)
	if err != nil || len(addresses) == 0 {
		return GitTarget{}, fmt.Errorf("resolve git host %q: %w", host, err)
	}
	var pinned net.IP
	for _, address := range addresses {
		ip := address.IP
		addr, valid := netip.AddrFromSlice(ip)
		if !valid || !safePublicGitAddress(addr.Unmap()) {
			return GitTarget{}, fmt.Errorf("git host %q resolved to unsafe address %q", host, ip)
		}
		if pinned == nil || (pinned.To4() == nil && ip.To4() != nil) {
			pinned = ip
		}
	}
	u.Host = host
	return GitTarget{URL: u, Host: host, PinnedIP: pinned.String()}, nil
}

var unsafeGitPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"), netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.168.0.0/16"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/4"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/128"), netip.MustParsePrefix("::1/128"),
	netip.MustParsePrefix("64:ff9b::/96"), netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002:a9fe::/32"),
	netip.MustParsePrefix("fc00::/7"), netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("ff00::/8"),
}

func safePublicGitAddress(addr netip.Addr) bool {
	if !addr.IsValid() || !addr.IsGlobalUnicast() || addr.IsPrivate() {
		return false
	}
	for _, prefix := range unsafeGitPrefixes {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

func (target GitTarget) CurlResolve() string {
	address := target.PinnedIP
	if strings.Contains(address, ":") {
		address = "[" + address + "]"
	}
	return target.Host + ":443:" + address
}
