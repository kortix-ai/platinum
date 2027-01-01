// Test scaffolding (not a test file): a fake browser behind a CDP WebSocket, with one tab that can show
// a Turnstile widget, the Cloudflare challenge page or a reCAPTCHA checkbox. It answers only the CDP
// methods the CAPTCHA tools use (and the pool's session setup); anything else is an error, so a tool
// that starts sending a new method fails here first. Every method sent is recorded.

export type FakeMode =
  /** A Turnstile widget whose token appears after a click on its checkbox. */
  | 'interactive'
  /** A Turnstile widget that never yields a token. */
  | 'never'
  /** The Cloudflare challenge page, which a click on its widget's checkbox clears. */
  | 'challenge'
  /** A reCAPTCHA v2 checkbox. */
  | 'recaptcha'
  /** A page with no CAPTCHA. */
  | 'none';

const PAGE = 'P1';
const WIDGET = 'F1';
const TS_URL = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/abc/0x4AAA/auto/fbE/new/normal/auto/';
const RC_URL = 'https://www.google.com/recaptcha/api2/anchor?ar=1&k=6Le-key&co=x&hl=en&size=normal';
/** The widget's iframe in the page, and its checkbox inside the iframe (iframe viewport px). */
export const IFRAME_BOX = { x: 40, y: 100, width: 300, height: 65 };
export const CHECKBOX = { x: 16, y: 20, width: 24, height: 24 };
export const TOKEN = 'FAKE-TURNSTILE-TOKEN-0123456789';

const quad = (b: { x: number; y: number; width: number; height: number }) =>
  ({ model: { border: [b.x, b.y, b.x + b.width, b.y, b.x + b.width, b.y + b.height, b.x, b.y + b.height], width: b.width, height: b.height } });

export function startFakeCdp(mode: FakeMode) {
  const st = { mode, methods: [] as string[], clicks: 0, solved: false, presses: [] as Array<{ x: number; y: number }>,
    fileInputs: [] as Array<{ nodeId: number; files: string[] }> };
  let sessions = 0;
  const sessionTarget = new Map<string, string>();
  const challengeUp = () => st.mode === 'challenge' && !st.solved;
  const hasWidget = () => st.mode === 'interactive' || st.mode === 'never' || challengeUp();
  const pageUrl = () => (st.mode === 'challenge' && st.solved ? 'https://site.example/home' : 'https://site.example/login');
  const title = () => (challengeUp() ? 'Just a moment...' : 'Site');

  const handle = (method: string, p: any, sessionId?: string): any => {
    st.methods.push(method);
    const target = sessionId ? sessionTarget.get(sessionId) : undefined;
    switch (method) {
      case 'Target.setDiscoverTargets': case 'Page.enable': case 'Page.setLifecycleEventsEnabled':
      case 'DOM.disable': case 'DOM.scrollIntoViewIfNeeded': case 'Target.detachFromTarget':
        return {};
      case 'Target.getTargets': {
        const infos: any[] = [{ targetId: PAGE, type: 'page', url: pageUrl(), title: title(), attached: false }];
        if (hasWidget()) infos.push({ targetId: WIDGET, type: 'iframe', url: TS_URL, title: '', parentFrameId: PAGE });
        if (st.mode === 'recaptcha') infos.push({ targetId: WIDGET, type: 'iframe', url: RC_URL, title: '', parentFrameId: PAGE });
        return { targetInfos: infos };
      }
      case 'Target.attachToTarget': {
        const id = `S${++sessions}`;
        sessionTarget.set(id, p.targetId);
        return { sessionId: id };
      }
      case 'Target.getTargetInfo':
        return { targetInfo: { targetId: p.targetId, type: 'page', url: pageUrl(), title: title() } };
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: PAGE, url: pageUrl() } } };
      case 'DOM.getDocument': {
        if (target === WIDGET) {
          // the widget's own document: a checkbox and its label, inside a (closed) shadow root
          const text = st.solved ? 'Success!' : st.mode === 'recaptcha' ? "I'm not a robot" : 'Verify you are human';
          const input = st.solved ? [] : [{ nodeId: 20, backendNodeId: 21, nodeType: 1, nodeName: 'INPUT', attributes: ['type', 'checkbox'] }];
          return { root: { nodeId: 10, backendNodeId: 10, nodeType: 9, nodeName: '#document', children: [{ nodeId: 11, backendNodeId: 11, nodeType: 1, nodeName: 'HTML', children: [{ nodeId: 12, backendNodeId: 12, nodeType: 1, nodeName: 'BODY', shadowRoots: [{ nodeId: 13, backendNodeId: 13, nodeType: 11, nodeName: '#document-fragment', children: [...input, { nodeId: 14, backendNodeId: 14, nodeType: 3, nodeName: '#text', nodeValue: text }] }] }] }] } };
        }
        return { root: { nodeId: 1, backendNodeId: 1, nodeType: 9, nodeName: '#document', children: [{ nodeId: 2, backendNodeId: 2, nodeType: 1, nodeName: 'HTML', children: [{ nodeId: 3, backendNodeId: 3, nodeType: 1, nodeName: 'HEAD', childNodeCount: 1 }, { nodeId: 4, backendNodeId: 4, nodeType: 1, nodeName: 'BODY', childNodeCount: 3 }] }] } };
      }
      case 'DOM.querySelector': {
        if (target === WIDGET) return { nodeId: st.mode === 'recaptcha' ? 22 : 0 };
        const sel = String(p.selector);
        if (sel.includes('#challenge-form')) return { nodeId: challengeUp() ? 5 : 0 };
        if (sel.includes('.cf-turnstile')) return { nodeId: hasWidget() ? 6 : 0 };
        // The page's file input (browser_upload's selector).
        if (sel === 'input[type=file]') return { nodeId: 30 };
        return { nodeId: 0 };
      }
      case 'DOM.querySelectorAll': {
        if (target === WIDGET) return { nodeIds: st.mode === 'recaptcha' ? [22] : [] };
        const sel = String(p.selector);
        if (sel.includes('cf-turnstile-response')) return { nodeIds: hasWidget() || st.solved ? [7] : [] };
        return { nodeIds: [] };
      }
      case 'DOM.getAttributes':
        if (p.nodeId === 22) return { attributes: ['id', 'recaptcha-anchor', 'aria-checked', 'false'] };
        return { attributes: ['type', 'hidden', 'name', 'cf-turnstile-response', 'value', st.solved && st.mode !== 'challenge' ? TOKEN : ''] };
      case 'DOM.setFileInputFiles':
        st.fileInputs.push({ nodeId: p.nodeId, files: p.files });
        return {};
      case 'DOM.getFrameOwner':
        return { backendNodeId: 9 };
      case 'DOM.getBoxModel':
        if (target === WIDGET) return quad(CHECKBOX);
        return quad(IFRAME_BOX);
      case 'Input.dispatchMouseEvent': {
        if (p.type === 'mousePressed') {
          st.presses.push({ x: p.x, y: p.y });
          st.clicks++;
          const inBox = p.x >= IFRAME_BOX.x + CHECKBOX.x && p.x <= IFRAME_BOX.x + CHECKBOX.x + CHECKBOX.width
            && p.y >= IFRAME_BOX.y + CHECKBOX.y && p.y <= IFRAME_BOX.y + CHECKBOX.y + CHECKBOX.height;
          if (inBox && (st.mode === 'interactive' || st.mode === 'challenge')) setTimeout(() => { st.solved = true; }, 300);
        }
        return {};
      }
    }
    throw Object.assign(new Error(`fake CDP: ${method} is not implemented`), { code: -32601 });
  };

  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('upgrade', { status: 400 }); },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw));
        try {
          const result = handle(msg.method, msg.params ?? {}, msg.sessionId);
          ws.send(JSON.stringify({ id: msg.id, result, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }));
        } catch (e) {
          ws.send(JSON.stringify({ id: msg.id, error: { code: (e as { code?: number }).code ?? -32000, message: (e as Error).message } }));
        }
      },
    },
  });
  return { url: `ws://127.0.0.1:${server.port}/devtools/browser/fake`, st, stop: () => server.stop(true) };
}
