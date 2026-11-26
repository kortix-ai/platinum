'use client';

// CLI login handshake. `pt login` opens this page with a localhost `callback`
// and a `state` nonce; when the (cookie-authenticated) user authorizes, we mint
// a scoped key via the existing POST /v1/auth/api-keys and redirect the token
// back to the CLI's local server. Security: we ONLY ever post a token to a
// loopback callback — never an arbitrary URL — and echo the state nonce back.
//
// The key is minted in the session's ACTIVE org, so the page lets the user pick
// which of their orgs that is (the same session switch the dashboard sidebar
// makes), and `pt login --org <id|slug|name>` preselects one via `?org=`.
import { useEffect, useState } from 'react';
import PtLogo from '@/components/pt-logo';
import { Button } from '@/components/ui/button';
import { activeOrgId, resolveOrg, switchOrg, type OrgRow } from './org-select';

type Phase = 'loading' | 'need-login' | 'ready' | 'authorizing' | 'done' | 'error';

function isLoopback(cb: string): boolean {
  try {
    const u = new URL(cb);
    return (u.protocol === 'http:' || u.protocol === 'https:')
      && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname);
  } catch { return false; }
}

export default function CliAuth() {
  const [phase, setPhase] = useState<Phase>('loading');
  const [err, setErr] = useState('');
  const [me, setMe] = useState<any>(null);
  const [params, setParams] = useState<{ callback: string; state: string; name: string } | null>(null);
  const [switching, setSwitching] = useState(false);
  const [notice, setNotice] = useState('');

  // Make `orgId` the session's active org, then show what /me now says. On a
  // failure the refreshed /me still replaces the list (a removed org drops out).
  const selectOrg = async (orgId: string) => {
    setSwitching(true);
    setNotice('');
    const res = await switchOrg(fetch, orgId);
    if (res.me) setMe(res.me);
    if (!res.ok) setNotice(res.error);
    setSwitching(false);
  };

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const callback = q.get('callback') || '';
    const state = q.get('state') || '';
    const name = (q.get('name') || 'cli').slice(0, 60);
    const wantedOrg = (q.get('org') || '').trim().slice(0, 200);
    if (!callback || !isLoopback(callback)) {
      setErr('This link is missing a valid local callback, so no token will be issued. Re-run `pt login`.');
      setPhase('error');
      return;
    }
    setParams({ callback, state, name });
    fetch('/v1/auth/me', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((m) => {
        setMe(m);
        setPhase('ready');
        if (!wantedOrg) return;
        // Preselect only among the user's own orgs: id, then slug, then name.
        const hit = resolveOrg(m?.orgs, wantedOrg);
        if (!hit) {
          const current = m?.activeOrg?.name ?? m?.orgId ?? 'your current organization';
          setNotice(`No organization of yours matches \u201c${wantedOrg}\u201d. The key will be created in ${current} unless you pick another below.`);
        } else if (hit.id !== activeOrgId(m)) {
          void selectOrg(hit.id);
        }
      })
      .catch(() => setPhase('need-login'));
  }, []);

  const authorize = async () => {
    if (!params) return;
    setPhase('authorizing');
    setErr('');
    try {
      const r = await fetch('/v1/auth/api-keys', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: `CLI · ${params.name}`.slice(0, 120), scopes: ['*'] }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      const { token } = await r.json();
      const url = new URL(params.callback);
      url.searchParams.set('token', token);
      url.searchParams.set('state', params.state);
      setPhase('done');
      window.location.href = url.toString();   // hand the token to the CLI's local server
    } catch (e: any) {
      setErr(String(e?.message || e));
      setPhase('error');
    }
  };

  const account = me?.user?.email ?? me?.userId ?? '—';
  const org = me?.activeOrg?.name ?? me?.orgId ?? '—';
  const orgs: OrgRow[] = Array.isArray(me?.orgs) ? me.orgs : [];
  const selectedOrg = activeOrgId(me) ?? '';

  return (
    <main className="min-h-screen flex items-center justify-center p-6" style={{ background: '#0a0a0b' }}>
      <div className="frame w-full max-w-[400px]" style={{ background: '#0c0c0e' }}>
        <div className="flex items-center gap-2.5 px-6 py-5" style={{ borderBottom: '1px solid #1b1b1e' }}>
          <span style={{ color: '#e8e8ec' }}><PtLogo suffix="CLI" /></span>
        </div>

        <div className="px-6 py-6">
          {phase === 'loading' && (
            <p className="text-[13px]" style={{ color: '#86868d' }}>Checking your session…</p>
          )}

          {phase === 'need-login' && (
            <>
              <h1 className="text-[15px] mb-2" style={{ color: '#e8e8ec' }}>Sign in to continue</h1>
              <p className="text-[13px] mb-5 leading-relaxed" style={{ color: '#86868d' }}>
                Log in to Platinum, then run <code style={{ color: '#c8c8ce' }}>pt login</code> again to authorize the CLI.
              </p>
              <a href="/dashboard" className="btn-primary">Sign in →</a>
            </>
          )}

          {(phase === 'ready' || phase === 'authorizing') && params && (
            <>
              <h1 className="text-[15px] mb-1.5" style={{ color: '#e8e8ec' }}>Authorize this device</h1>
              <p className="text-[13px] mb-4 leading-relaxed" style={{ color: '#86868d' }}>
                Grant <code style={{ color: '#c8c8ce' }}>pt</code> on <span style={{ color: '#c8c8ce' }}>{params.name}</span> access to your account.
              </p>

              <div className="text-[12px] mb-4" style={{ border: '1px solid #1b1b1e' }}>
                <div className="flex justify-between px-3 py-2" style={{ borderBottom: '1px solid #1b1b1e' }}>
                  <span style={{ color: '#86868d' }}>account</span>
                  <span style={{ color: '#c8c8ce' }}>{account}</span>
                </div>
                <div className="flex items-center justify-between gap-3 px-3 py-2">
                  <label htmlFor="cli-auth-org" style={{ color: '#86868d' }}>org</label>
                  {orgs.length > 1 ? (
                    <select
                      id="cli-auth-org"
                      value={selectedOrg}
                      disabled={switching || phase === 'authorizing'}
                      onChange={(e) => { if (e.target.value && e.target.value !== selectedOrg) void selectOrg(e.target.value); }}
                      className="text-right"
                      style={{ background: '#0c0c0e', color: '#c8c8ce', border: '1px solid #1b1b1e', padding: '2px 6px', maxWidth: '230px' }}
                    >
                      {orgs.map((o) => (
                        <option key={o.id} value={o.id}>{o.name || o.slug || o.id}</option>
                      ))}
                    </select>
                  ) : (
                    <span style={{ color: '#c8c8ce' }}>{org}</span>
                  )}
                </div>
              </div>

              {notice && (
                <p role="status" className="text-[12px] mb-4 leading-relaxed" style={{ color: '#f0b45c' }}>{notice}</p>
              )}

              <p className="text-[11.5px] mb-5 leading-relaxed" style={{ color: '#86868d' }}>
                Creates a full-access API key in the org above · revoke it anytime under Dashboard → API&nbsp;Keys.
              </p>

              <div className="flex gap-2.5">
                <Button variant="primary" onClick={authorize} disabled={phase === 'authorizing' || switching}>
                  {phase === 'authorizing' ? 'Authorizing…' : switching ? 'Switching org…' : 'Authorize'}
                </Button>
                <a href="/dashboard" className="btn-secondary">Cancel</a>
              </div>
            </>
          )}

          {phase === 'done' && (
            <>
              <h1 className="text-[15px] mb-1.5" style={{ color: '#34d399' }}>Authorized</h1>
              <p className="text-[13px] leading-relaxed" style={{ color: '#86868d' }}>
                The CLI is signed in. You can close this window and return to your terminal.
              </p>
            </>
          )}

          {phase === 'error' && (
            <>
              <h1 className="text-[15px] mb-2" style={{ color: '#c8c8ce' }}>Something went wrong</h1>
              <p className="text-[13px] break-words" style={{ color: '#86868d' }}>{err}</p>
            </>
          )}
        </div>

        {phase !== 'done' && (
          <div className="px-6 py-3" style={{ borderTop: '1px solid #1b1b1e' }}>
            <p className="text-[11px]" style={{ color: '#86868d' }}>
              No browser? <code style={{ color: '#86868d' }}>pt login --token pt_live_…</code>
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
