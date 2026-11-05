/**
 * A test server that listens now, on a port of its own, and gets its handler
 * later. An auth test needs its base URL in the environment before it imports the
 * auth module, and used to find one by binding port 0, closing it, and binding the
 * same port again after the import. In that gap another test file of the parallel
 * api-int run could take the port: "Failed to start server. Is port 37071 in use?"
 * (Dev deploy of 362909291, auth.reservedmetadata.int.test.ts). Here nothing is
 * ever released: requests before serve() answer 503.
 */
type Handler = (req: Request) => Response | Promise<Response>;

export function lateServer() {
  let handler: Handler | null = null;
  const server = Bun.serve({ port: 0, fetch: (req) => (handler ? handler(req) : new Response('starting', { status: 503 })) });
  return {
    server,
    port: server.port as number,
    serve(h: Handler) { handler = h; return server; },
  };
}
