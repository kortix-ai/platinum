/**
 * An HTTP passthrough on a fixed port, used to simulate a lix-server outage without
 * touching the real server: `stop()` closes the port, so the client gets connection
 * refused exactly as it would from a killed server, and `start()` brings the same
 * origin back.
 */
export class HttpProxy {
  private server: ReturnType<typeof Bun.serve> | undefined;
  private readonly target: URL;

  constructor(readonly port: number, targetUrl: string) {
    this.target = new URL(targetUrl);
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get running(): boolean {
    return this.server !== undefined;
  }

  start(): void {
    if (this.server) return;
    const target = this.target;
    this.server = Bun.serve({
      port: this.port,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      async fetch(request) {
        const incoming = new URL(request.url);
        const forwarded = new URL(incoming.pathname + incoming.search, target);
        const headers = new Headers(request.headers);
        headers.delete("host");
        try {
          const response = await fetch(forwarded, {
            method: request.method,
            headers,
            body: request.body ? await request.arrayBuffer() : undefined,
            redirect: "manual",
          });
          return new Response(response.body, {
            status: response.status,
            headers: response.headers,
          });
        } catch (error) {
          return new Response(String(error), { status: 502 });
        }
      },
    });
  }

  /** The "outage": the port stops accepting, in-flight requests are cut. */
  stop(): void {
    this.server?.stop(true);
    this.server = undefined;
  }
}

/** Asks the OS for a port, then gives it back, so the proxy can bind it repeatedly. */
export function reservePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
  const port = probe.port!;
  probe.stop(true);
  return port;
}
