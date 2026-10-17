// The control plane → host half of a /terminal session: every byte the user types,
// on its way to the host-agent's aec-pty tunnel and from there into the guest PTY.
//
// WHY THIS EXISTS. Keystrokes sent right after the WebSocket opened were dropped,
// silently, whenever the client was close to the control plane (2026-10-16: 0 of 9
// delivered from the bench CP box itself, 3 of 3 from 36 ms away). Two Bun facts
// made that happen, both measured on 1.4.2:
//
//   1. `await Bun.connect({ tls })` resolves BEFORE the TLS handshake completes,
//      and a write in that window returns 0 and is discarded — not queued. The
//      socket's `open` handler only runs after the handshake. server.ts flushed
//      the keystrokes it had buffered during the connect right after the await,
//      i.e. exactly inside that window.
//   2. Bun sockets do not buffer: `write()` returns how many bytes it took, and
//      the rest is the caller's to keep and resend on `drain`. A large paste that
//      outran the socket buffer lost its tail the same way.
//
// So bytes are only written once the tunnel is READY — the host's `101` seen and
// the in-VM agent's ack frame stripped, which means the PTY is attached — and a
// short write keeps its remainder for the next `drain`. The upgrade request itself
// is control traffic: it goes first, before ready, and is what makes ready happen.
//
// The queues are bounded. A client that types more than PRE_READY_LIMIT before
// the shell exists, or that the guest cannot keep up with by BACKLOG_LIMIT, is
// told so with a close code rather than having the input dropped mid-stream.

export const PRE_READY_LIMIT = 64 * 1024;
export const BACKLOG_LIMIT = 8 * 1024 * 1024;
/** RFC 6455 1013 "Try Again Later": the input was refused, nothing was half-sent. */
export const OVERFLOW_CLOSE_CODE = 1013;

/** Writes what it can and returns the byte count, as a Bun socket does; -1 = closed. */
export type SocketWrite = (bytes: Uint8Array) => number;

export class TerminalUpstream {
  private control: Uint8Array[] = [];
  private data: Uint8Array[] = [];
  private queued = 0;
  private ready = false;
  private closed = false;

  constructor(
    private write: SocketWrite | null = null,
    private readonly limits = { preReady: PRE_READY_LIMIT, backlog: BACKLOG_LIMIT },
  ) {}

  /** The socket became writable (Bun's `open`, after the TLS handshake). */
  attach(write: SocketWrite): void {
    this.write = write;
    this.flush();
  }

  /** Bytes that must precede everything else (the upgrade request). */
  sendControl(bytes: Uint8Array): void {
    this.control.push(bytes);
    this.flush();
  }

  /**
   * A keystroke frame from the client. Returns false when it would overflow the
   * bound — the caller closes the WebSocket with OVERFLOW_CLOSE_CODE.
   */
  push(bytes: Uint8Array): boolean {
    if (this.closed) return true;
    const limit = this.ready ? this.limits.backlog : this.limits.preReady;
    if (this.queued + bytes.length > limit) return false;
    this.data.push(bytes);
    this.queued += bytes.length;
    this.flush();
    return true;
  }

  /** The host's 101 has been seen and the agent's ack stripped: the PTY is attached. */
  markReady(): void {
    this.ready = true;
    this.flush();
  }

  /** Bun's `drain`: the socket can take more. */
  drain(): void {
    this.flush();
  }

  close(): void {
    this.closed = true;
    this.control = [];
    this.data = [];
    this.queued = 0;
  }

  /** Bytes accepted from the client but not yet taken by the socket. */
  get pending(): number {
    return this.queued;
  }

  get isReady(): boolean {
    return this.ready;
  }

  private flush(): void {
    if (this.closed || !this.write) return;
    if (!this.drainQueue(this.control, false)) return;
    if (this.ready) this.drainQueue(this.data, true);
  }

  // Returns true when the queue emptied; false when the socket stopped taking bytes.
  private drainQueue(q: Uint8Array[], counted: boolean): boolean {
    while (q.length) {
      const head = q[0];
      const n = this.write!(head);
      if (n < 0) { this.close(); return false; }
      if (counted) this.queued -= Math.min(n, head.length);
      if (n >= head.length) { q.shift(); continue; }
      q[0] = head.subarray(n);
      return false;
    }
    return true;
  }
}
