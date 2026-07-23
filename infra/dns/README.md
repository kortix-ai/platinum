# Agent discovery DNS

Platinum publishes DNS for AI Discovery records in Cloudflare. The records point only to deployed, public agent surfaces:

```dns
_index._agents.platinum.dev. 3600 IN SVCB 1 www.platinum.dev. mandatory=alpn,port,key65400 alpn="h2" port=443 key65400="/.well-known/agent-skills/index.json"
_mcp._agents.platinum.dev.   3600 IN SVCB 1 api.platinum.dev. mandatory=alpn,port,key65400 alpn="mcp,h2" port=443 key65400="/mcp" key65401="/.well-known/mcp/server-card.json"
```

`key65400` and `key65401` are private-use SvcParamKeys. DNS-AID is still an Internet-Draft, so unregistered names such as `well-known` must not be placed directly in public wire-format records.

Publish or update the records with:

```bash
CLOUDFLARE_API_TOKEN=... infra/scripts/publish-agent-discovery-dns.sh
```

The token needs Zone DNS Edit and Zone DNSSEC Edit for `platinum.dev`. The script enables Cloudflare DNSSEC and prints the DS parameters. `platinum.dev` uses Namecheap as registrar, so add those DS parameters at Namecheap to complete the chain of trust.

For emergency operator use, the script also accepts `CLOUDFLARE_GLOBAL_API_KEY`
with `CLOUDFLARE_EMAIL`. Prefer a scoped API token and rotate any global key
immediately after use.

Validate after DNS and registrar propagation:

```bash
dig +short SVCB _index._agents.platinum.dev
dig +short SVCB _mcp._agents.platinum.dev
dig +short DS platinum.dev
dig +dnssec DNSKEY platinum.dev
```
