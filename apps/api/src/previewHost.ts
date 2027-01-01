// The hostname a preview URL is minted on: `<port>-<shortid>[.<region>].<domain>`.
//
// The host edge (apps/edge parseHost) and the control plane gateway
// (sandboxProxy.matchSandboxHost) read ONLY the first label, so both shapes
// resolve to the same sandbox. What differs is what DNS and TLS must cover.
import { PT_REGION } from './cpRegion';
import { isPublicRegion, publicRegionForDatacenter } from './regions';

/**
 * The `.<region>` label for a sandbox's preview hostname, or '' for the flat
 * shape.
 *
 * The label exists so that, on a deployment with one control plane per region,
 * DNS alone routes a preview to the control plane that owns the sandbox: no
 * lookup, no cross-region proxy hop (~87 ms each way, forever, for every URL
 * issued in the flat shape). Such a control plane runs with PT_REGION set.
 *
 * A control plane WITHOUT PT_REGION manages every host itself (cpRegion.ts), so
 * there is nothing to route between and the label buys nothing. It would cost
 * something: a wildcard certificate and the stock Caddy site `*.<domain>` each
 * match exactly one label, so `8080-<id>.eu-west.<domain>` fails the TLS
 * handshake on an install that followed the documented one-record setup. Such
 * an install mints the flat shape.
 *
 * With PT_REGION set, the label is the sandbox's PUBLIC region, not its
 * datacenter: sandboxes.region stores the DC (nl-ams) and a public region
 * (eu-west) spans several, so labelling with the DC would change a sandbox's URL
 * when it moves between DCs of one region. publicRegionForDatacenter passes an
 * unrecognised DC through unchanged, and `.not-a-real-dc.<domain>` has no record
 * and no certificate, so only a genuine public region labels; anything else (or
 * an unplaced sandbox) falls back to the flat shape, which always resolves.
 * Each public region needs its own `*.<region>.<domain>` record and edge site.
 */
export function previewRegionLabel(sandboxRegion: string | null | undefined, cpRegion: string = PT_REGION): string {
  if (!cpRegion) return '';
  const r = publicRegionForDatacenter(sandboxRegion ?? null);
  return r && isPublicRegion(r) ? `.${r}` : '';
}

/** The preview hostname for `port` on sandbox `shortId`. Without a preview
 *  domain it is a nip.io name on `publicIp`, which never carries a region. */
export function previewHostname(port: number, shortId: string, regionLabel: string, sbxDomain: string, publicIp: string): string {
  return sbxDomain
    ? `${port}-${shortId}${regionLabel}.${sbxDomain}`
    : `${port}-${shortId}.${publicIp}.nip.io`;
}
