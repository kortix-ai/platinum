// Fault injection on rig hosts, used only by the chaos scenarios (s.15 item 11).
// The interface is fixed here; the implementation is wired in the proving phase
// (it needs root on the dev hosts). Until then every call raises Skip, so the
// chaos scenarios report SKIP with the exact fault they need instead of passing.
import { Skip } from './harness';

export interface HostCtl {
  /** SIGKILL the host-agent (systemd restarts it); resolves when it is active again. */
  killAgent(hostAlias: string): Promise<void>;
  /** Drop egress to the S3 endpoint for durationMs (nft), then restore it. */
  blockS3(hostAlias: string, durationMs: number): Promise<void>;
  /** Hard reset (no clean shutdown); resolves when the host heartbeats again. */
  hardReset(hostAlias: string): Promise<void>;
  /** SIGKILL only the ublk server side of vold for one mount (UBLK user recovery path). */
  killVoldBackend(hostAlias: string, mountId: string): Promise<void>;
  /** Wait until a log line matching re appears in the agent journal (e.g. mid-upload). */
  awaitLog(hostAlias: string, re: RegExp, timeoutMs: number): Promise<string>;
}

class Unwired implements HostCtl {
  private no(what: string): never { throw new Skip(`host control not wired: ${what} (see e2e/README.md, chaos)`); }
  killAgent(h: string) { return this.no(`killAgent(${h})`); }
  blockS3(h: string) { return this.no(`blockS3(${h})`); }
  hardReset(h: string) { return this.no(`hardReset(${h})`); }
  killVoldBackend(h: string) { return this.no(`killVoldBackend(${h})`); }
  awaitLog(h: string) { return this.no(`awaitLog(${h})`); }
}

export const hostctl: HostCtl = new Unwired();
