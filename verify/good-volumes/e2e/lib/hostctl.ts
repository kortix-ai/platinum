// Fault injection on rig hosts, used only by the chaos scenarios (s.15 item 11).
// Each fault runs over ssh with sudo on the dev hosts (ubuntu@<tailnet ip>,
// key from GV_SSH_KEY or ~/.ssh/id_ed25519). A hard reset is a real reboot, so
// it runs only with GV_CHAOS_REBOOT=1; otherwise that call raises Skip.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Skip } from './harness';
import { loadRig } from './rig';

export interface HostCtl {
  /** SIGKILL the host-agent (systemd restarts it); resolves when it is active again. */
  killAgent(hostAlias: string): Promise<void>;
  /**
   * Drop egress to the S3 endpoint for durationMs (nft), then restore it.
   * onBlocked runs once the drop is in place (installing it takes seconds).
   */
  blockS3(hostAlias: string, durationMs: number, onBlocked?: () => void): Promise<void>;
  /** Hard reset (no clean shutdown); resolves when the host heartbeats again. */
  hardReset(hostAlias: string): Promise<void>;
  /** Clean reboot (systemctl reboot); resolves when the host heartbeats again. GV_CHAOS_REBOOT=1 only. */
  cleanReboot(hostAlias: string): Promise<void>;
  /** Runs a root shell script on the host; resolves with stdout. */
  sh(hostAlias: string, script: string, timeoutMs?: number): Promise<string>;
  /** SIGKILL only the ublk server side of vold for one mount (UBLK user recovery path). */
  killVoldBackend(hostAlias: string, mountId: string): Promise<void>;
  /** Wait until a log line matching re appears in the agent journal (e.g. mid-upload). */
  awaitLog(hostAlias: string, re: RegExp, timeoutMs: number): Promise<string>;
}

const KEY = process.env.GV_SSH_KEY ?? join(homedir(), '.ssh', 'id_ed25519');

function ipOf(alias: string): string {
  const h = loadRig().hosts.find((x) => x.alias === alias || x.id === alias);
  if (!h) throw new Error(`no rig host ${alias}`);
  return h.internal_ip;
}

/**
 * Runs a script on the host as root; resolves with stdout, throws on a
 * non-zero exit. The script arrives on bash's stdin, so anything it puts in
 * the background must read /dev/null, or it eats the rest of the script.
 */
async function ssh(alias: string, script: string, timeoutMs = 120_000): Promise<string> {
  const p = Bun.spawn(['ssh', '-i', KEY, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', `ubuntu@${ipOf(alias)}`, 'sudo bash -s'], {
    stdin: new Blob([script]), stdout: 'pipe', stderr: 'pipe',
  });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`ssh ${alias}: exit ${code}: ${err.slice(0, 400)}`);
  return out;
}

/** Waits until the control plane would place on the host again: ready, volume-capable, reachable, beating since `since`. */
async function waitSchedulable(alias: string, since: number, timeoutMs = 300_000) {
  const rig = loadRig();
  const ip = ipOf(alias);
  const end = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < end) {
    try {
      const r = await fetch(`${rig.cp}/v1/admin/hosts`, { headers: { authorization: `Bearer ${rig.adminToken}` } });
      const body: any = await r.json();
      const h = (Array.isArray(body) ? body : body.hosts ?? []).find((x: any) => x.internal_ip === ip);
      // Cordoned hosts take no placements: after a reboot the edge proxy
      // comes up a minute or two after the agent, cordoned edge_down meanwhile.
      const cordoned = String(h?.metadata?.cordoned ?? '') === 'true';
      last = JSON.stringify({ state: h?.state, vol_v: h?.vol_v, proxy_reachable: h?.proxy_reachable, cordoned: cordoned ? h?.metadata?.cordonReason ?? true : false, last_heartbeat: h?.last_heartbeat });
      if (h && h.state === 'ready' && Number(h.vol_v) >= 1 && h.proxy_reachable === true && !cordoned && Date.parse(h.last_heartbeat) > since) return;
    } catch { /* retry */ }
    await Bun.sleep(1000);
  }
  throw new Error(`${alias} not schedulable again within ${timeoutMs} ms: ${last}`);
}

class Ssh implements HostCtl {
  async killAgent(h: string) {
    const since = Date.now();
    // The main process only: vold runs in its own session and keeps serving.
    await ssh(h, `set -e
      old=$(systemctl show -p MainPID --value platinum-host-agent)
      kill -9 "$old"
      for i in $(seq 1 60); do
        new=$(systemctl show -p MainPID --value platinum-host-agent)
        if [ "$new" != 0 ] && [ "$new" != "$old" ] && systemctl is-active -q platinum-host-agent; then break; fi
        sleep 0.5
      done
      for i in $(seq 1 60); do journalctl -u platinum-host-agent --since "-60s" | grep -q "volumes: adopted running daemon\\|volumes: daemon pid=.* up" && exit 0; sleep 0.5; done
      echo "agent did not reattach to the volume daemon" >&2; exit 1`);
    await waitSchedulable(h, since);
  }

  async blockS3(h: string, durationMs: number, onBlocked?: () => void) {
    await ssh(h, `set -e
      # All outbound HTTPS: the endpoint rotates over more v4 and v6 prefixes
      # than a handful of lookups finds, and the host makes no other HTTPS
      # calls that matter here (the control plane and the tailnet are not 443).
      nft add table inet gv_chaos
      nft add chain inet gv_chaos out '{ type filter hook output priority 0 ; }'
      nft add rule inet gv_chaos out tcp dport 443 drop
      ( sleep ${Math.ceil(durationMs / 1000)}; nft delete table inet gv_chaos ) >/dev/null 2>&1 < /dev/null &`);
    onBlocked?.();
    await Bun.sleep(durationMs);
    // The host drops the table itself; make sure it is gone before returning.
    await ssh(h, 'for i in $(seq 1 20); do nft list table inet gv_chaos >/dev/null 2>&1 || exit 0; sleep 0.5; done; nft delete table inet gv_chaos');
  }

  async hardReset(h: string) {
    return this.reboot(h, 'nohup sh -c "sleep 1; echo 1 > /proc/sys/kernel/sysrq; echo b > /proc/sysrq-trigger" >/dev/null 2>&1 &');
  }

  async cleanReboot(h: string) {
    return this.reboot(h, 'nohup sh -c "sleep 1; systemctl reboot" >/dev/null 2>&1 &');
  }

  sh(h: string, script: string, timeoutMs?: number) { return ssh(h, script, timeoutMs); }

  private async reboot(h: string, how: string) {
    if (process.env.GV_CHAOS_REBOOT !== '1') throw new Skip(`this reboots ${h}; run with GV_CHAOS_REBOOT=1`);
    const boot = (await ssh(h, 'cat /proc/sys/kernel/random/boot_id')).trim();
    await ssh(h, how).catch(() => {});
    const end = Date.now() + 15 * 60_000;
    while (Date.now() < end) {
      await Bun.sleep(10_000);
      try {
        const now = (await ssh(h, 'cat /proc/sys/kernel/random/boot_id; systemctl is-active platinum-host-agent', 20_000)).trim().split('\n');
        if (now[0] !== boot && now[1] === 'active') return waitSchedulable(h, Date.now() - 60_000);
      } catch { /* still rebooting */ }
    }
    throw new Error(`${h} did not come back within 15 minutes`);
  }

  async killVoldBackend(h: string, _mountId: string) {
    // The ublk server lives in the volume daemon: SIGKILL it and the kernel
    // quiesces the devices until the supervisor's next daemon recovers them.
    await ssh(h, `set -e
      pid=$(fuser /run/platinum/vol/vold.lock 2>/dev/null | tr -d ' ' || true)
      [ -n "$pid" ] || pid=$(fuser /var/platinum/data/vol/vold.lock 2>/dev/null | tr -d ' ' || true)
      [ -n "$pid" ] || pid=$(pgrep -f -- '[_]_vold' | head -1)
      [ -n "$pid" ] || { echo "no volume daemon" >&2; exit 1; }
      kill -9 $pid`);
  }

  async awaitLog(h: string, re: RegExp, timeoutMs: number) {
    const flags = re.flags.includes('i') ? '-i' : '';
    const pat = re.source.replace(/'/g, `'\\''`);
    // Lines from the moment of the call (a second of slack for clock skew),
    // read by time rather than by following: a follower on a large journal
    // takes seconds to seek to its end and misses what happens meanwhile.
    const since = (Date.now() / 1000 - 1).toFixed(3);
    const out = await ssh(h, `end=$(( $(date +%s) + ${Math.ceil(timeoutMs / 1000)} ))
      while [ $(date +%s) -le $end ]; do
        journalctl -u platinum-host-agent --since "@${since}" -o cat --no-pager 2>/dev/null | grep -m1 -E ${flags} '${pat}' && exit 0
        sleep 0.2
      done
      true`, timeoutMs + 30_000);
    if (!out.trim()) throw new Error(`no log line matching ${re} on ${h} within ${timeoutMs} ms`);
    return out.trim();
  }
}

export const hostctl: HostCtl = new Ssh();
