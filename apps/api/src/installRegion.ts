// How the served /install.sh decides which region a new host joins.
//
// The region feeds hosts.region and the snapshot-compat family, so a wrong one
// silently mis-places workloads. Order: the REGION positional argument, else a
// PT_REGION set inside the remote shell, else the region the bootstrap token was
// minted for. With none of them the installer refuses instead of guessing
// (host-install.sh already refuses the same way).

/** A region (or zone) name safe to embed in a shell command: never an option like --gpu. */
export const REGION_SHAPE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The exit status the installer refuses with when no region is known. */
export const NO_REGION_EXIT = 5;

/** The bash block that sets PT_REGION and PT_ZONE in the served installer. */
export function installRegionBlock(tokenRegion: string | null | undefined): string {
  const fromToken = tokenRegion && REGION_SHAPE.test(tokenRegion) ? tokenRegion : '';
  return `PT_TOKEN_REGION='${fromToken}'
PT_REGION="\${3:-\${PT_REGION:-\$PT_TOKEN_REGION}}"
if [ -z "\$PT_REGION" ]; then
  echo "[install] no region: pass it after API_URL (… | sudo bash -s -- <BOOTSTRAP_TOKEN> <API_URL> <REGION> [ZONE])," >&2
  echo "[install] or mint the bootstrap token with a region. Refusing to guess one: a wrong region mis-places workloads." >&2
  exit ${NO_REGION_EXIT}
fi
PT_ZONE="\${4:-\${PT_ZONE:-\${PT_REGION}-1}}"`;
}
