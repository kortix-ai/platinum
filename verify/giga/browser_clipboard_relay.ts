// Loopback viewer relay for the browser clipboard regression. Only getLiveInfo can be
// overridden (disabled comparison, or to pair candidate web with Dev before API merge).
const { upstream, viewerOrigin, grant } = await Bun.stdin.json();
const server = Bun.serve<{ remote: WebSocket; pending: string[]; asks: Set<number> }>({
  hostname: '127.0.0.1', port: 0,
  fetch(req, server) {
    if (new URL(req.url).pathname === '/seed') return new Response('clipboard fixture');
    if (req.headers.get('origin') !== viewerOrigin) return new Response(null, { status: 403 });
    if (!server.upgrade(req, { data: { remote: new WebSocket(upstream), pending: [], asks: new Set() } })) {
      return new Response(null, { status: 400 });
    }
  },
  websocket: {
    open(ws) {
      const { remote, pending, asks } = ws.data;
      remote.onopen = () => { for (const msg of pending.splice(0)) remote.send(msg); };
      remote.onmessage = ({ data }) => {
        if (typeof grant === 'boolean') {
          const msg = JSON.parse(String(data));
          if (asks.delete(msg.id) && msg.result) {
            msg.result.clipboard_paste = grant;
            msg.result.screen = false;  // Fixture is explicitly the CDP screencast.
            ws.send(JSON.stringify(msg));
            return;
          }
        }
        ws.send(String(data));
      };
      remote.onerror = () => ws.close(1011, 'fixture upstream error');
      remote.onclose = () => ws.close();
    },
    message(ws, data) {
      const text = String(data);
      if (typeof grant === 'boolean') {
        const msg = JSON.parse(text);
        if (msg.method === 'Platinum.getLiveInfo') ws.data.asks.add(msg.id);
      }
      if (ws.data.remote.readyState === WebSocket.OPEN) ws.data.remote.send(text);
      else ws.data.pending.push(text);
    },
    close(ws) { ws.data.remote.close(); },
  },
});
console.log(server.port);
