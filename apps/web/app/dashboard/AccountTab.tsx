'use client';

// The Account page (/dashboard#account): the signed-in person's own settings as grouped rows. Each group has a
// quiet label above one surface; each row is a title and one line on the left and its control on the right, rows
// split by inset hairlines. Square corners throughout. Styles: shell.css (dx-sgroup, dx-srow).
//
// Profile: picture, name (saves on Enter or blur), email (read-only), sign-in method. Security: password (dialog;
// credential accounts only). Appearance: theme. More: sign out, delete account (dialog asks for the password and
// the email typed back).

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { Dialog, DialogContent } from '@/components/ui/overlay';
import { toast } from '@/lib/toast';
import { Avatar } from './Avatar';

type Me = {
  user?: { id?: string; name?: string | null; email?: string | null; image?: string | null } | null;
  providers?: string[];
  hasPassword?: boolean;
} | null | undefined;

type User = NonNullable<NonNullable<Me>['user']>;
type Api = { patch: (path: string, body: unknown) => Promise<unknown> };

/** The display-name cap the auth server enforces (USER_FIELD_CAPS.name in apps/api/src/auth/index.ts). */
const NAME_MAX = 80;

const providerLabel = (p: string) => ({ google: 'Google', github: 'GitHub' } as Record<string, string>)[p] ?? (p[0].toUpperCase() + p.slice(1));

/* ── groups and rows ──────────────────────────────────────────────────────── */

export function SettingsGroup({ id, label, children }: { id: string; label: ReactNode; children: ReactNode }) {
  return (
    <section className="dx-sgroup" aria-labelledby={`sg-${id}`}>
      <h2 className="dx-sgroup-label" id={`sg-${id}`}>{label}</h2>
      <div className="dx-sgroup-card">{children}</div>
    </section>
  );
}

export function SettingsRow({ title, description, children, error }: {
  title: ReactNode;
  description?: ReactNode;
  /** The control on the right. */
  children?: ReactNode;
  /** Replaces the description in red while set. */
  error?: ReactNode;
}) {
  return (
    <div className="dx-srow">
      <div className="dx-srow-text">
        <div className="dx-srow-title">{title}</div>
        {(error || description) && <p className="dx-srow-desc" data-error={error ? '' : undefined}>{error || description}</p>}
      </div>
      {children && <div className="dx-srow-control">{children}</div>}
    </div>
  );
}

/* ── page ─────────────────────────────────────────────────────────────────── */

export function AccountTab({
  api, me, onLogout, onRefreshMe, theme, onSetTheme, fileToAvatarDataUrl, trackCredentialChange,
}: {
  api: Api;
  me: Me;
  onLogout: () => void;
  onRefreshMe?: () => void;
  theme: 'light' | 'dark';
  onSetTheme: (t: 'light' | 'dark') => void;
  fileToAvatarDataUrl: (file: File) => Promise<string>;
  /** Wraps a fetch that rotates the session so in-flight 401s wait for the new cookie (page.tsx). */
  trackCredentialChange: (p: Promise<Response>) => Promise<Response>;
}) {
  const user = me?.user;
  if (!user) return null;
  const oauth = (me?.providers ?? []).filter(p => p && p !== 'credential');
  // An older control plane does not report hasPassword: show the row (no regression).
  const hasPassword = me?.hasPassword !== false;
  const methods = [...oauth.map(providerLabel), ...(hasPassword ? ['Email and password'] : [])];

  return (
    <div className="dx-settings">
      <SettingsGroup id="profile" label="Profile">
        <AvatarRow api={api} user={user} onRefreshMe={onRefreshMe} fileToAvatarDataUrl={fileToAvatarDataUrl} />
        <NameRow user={user} onRefreshMe={onRefreshMe} />
        <SettingsRow title="Email" description="Used to sign in, can't be changed here">
          <Input value={user.email ?? ''} readOnly aria-label="Email" className="dx-srow-input" />
        </SettingsRow>
        <SettingsRow title="Sign-in method" description="How you get into this account">
          <span className="dx-srow-value">{methods.join(', ') || 'Email'}</span>
        </SettingsRow>
      </SettingsGroup>

      {hasPassword && (
        <SettingsGroup id="security" label="Security">
          <PasswordRow trackCredentialChange={trackCredentialChange} />
        </SettingsGroup>
      )}

      <SettingsGroup id="appearance" label="Appearance">
        <SettingsRow title="Theme" description="Dark or light, on this device only">
          <Select aria-label="Theme" value={theme} className="dx-srow-select"
            onValueChange={(v) => onSetTheme(v as 'light' | 'dark')}
            options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]} />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup id="more" label="More">
        <SettingsRow title="Sign out" description="End this session on this device">
          <Button variant="secondary" size="sm" onClick={onLogout}>Sign out</Button>
        </SettingsRow>
        <DeleteAccountRow email={user.email ?? ''} onLogout={onLogout} />
      </SettingsGroup>
    </div>
  );
}

/* ── picture ──────────────────────────────────────────────────────────────── */

function AvatarRow({ api, user, onRefreshMe, fileToAvatarDataUrl }: {
  api: Api;
  user: User;
  onRefreshMe?: () => void;
  fileToAvatarDataUrl: (file: File) => Promise<string>;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  // `image` may be a pending conversion: a corrupt file rejects there, and that lands in the same catch as the upload.
  const save = async (image: string | null | Promise<string>, done: string) => {
    setBusy(true);
    try {
      await api.patch('/v1/auth/profile', { image: await image });
      toast.success(done);
      onRefreshMe?.();
    } catch (err) {
      toast.error('Could not update your picture: ' + String((err as Error)?.message || err));
    } finally { setBusy(false); }
  };
  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';   // picking the same file again fires onChange again
    if (!file) return;
    if (!file.type.startsWith('image/')) { toast.error('Choose an image file.'); return; }
    await save(fileToAvatarDataUrl(file), 'Picture updated');
  };
  const pick = () => fileRef.current?.click();

  const tile = (
    <span className="dx-avatar-edit" data-busy={busy ? '' : undefined}>
      <Avatar user={user} size={40} />
    </span>
  );

  return (
    <SettingsRow title="Profile picture" description="PNG, JPEG, WebP or GIF, cropped to a square">
      {user.image ? (
        <Menu>
          <MenuTrigger asChild>
            <button type="button" className="dx-avatar-trigger" aria-label="Change picture" disabled={busy}>{tile}</button>
          </MenuTrigger>
          <MenuContent align="end" className="dx-menu">
            <MenuItem onSelect={pick}>Upload a new picture</MenuItem>
            <MenuItem danger onSelect={() => save(null, 'Picture removed')}>Remove picture</MenuItem>
          </MenuContent>
        </Menu>
      ) : (
        <button type="button" className="dx-avatar-trigger" aria-label="Upload a picture" disabled={busy} onClick={pick}>{tile}</button>
      )}
      <input ref={fileRef} type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif" onChange={onFile} />
    </SettingsRow>
  );
}

/* ── name ─────────────────────────────────────────────────────────────────── */

function NameRow({ user, onRefreshMe }: { user: User; onRefreshMe?: () => void }) {
  const saved = user.name ?? '';
  const [name, setName] = useState(saved);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setName(saved); }, [saved]);
  const trimmed = name.trim();
  const tooLong = trimmed.length > NAME_MAX;
  const canSave = trimmed !== saved.trim() && trimmed.length > 0 && !tooLong && !busy;

  // Saves on Enter or when the field loses focus; Escape puts the saved name back.
  const submit = async () => {
    if (!canSave) return;
    setBusy(true);
    try {
      // The auth server's own route; same-origin with credentials so its CSRF check sees our Origin.
      const r = await fetch('/api/auth/update-user', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.message || ('HTTP ' + r.status));
      }
      toast.success('Name saved');
      onRefreshMe?.();
    } catch (err) {
      toast.error('Could not save your name: ' + String((err as Error)?.message || err));
    } finally { setBusy(false); }
  };

  return (
    <SettingsRow title="Name" description="Shown to the people in your organizations"
      error={tooLong ? `Use ${NAME_MAX} characters at most` : undefined}>
      <Input value={name} aria-label="Name" className="dx-srow-input" autoComplete="name" disabled={busy}
        aria-invalid={tooLong || undefined}
        onChange={(e) => setName(e.target.value)}
        onBlur={submit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') setName(saved);
        }} />
    </SettingsRow>
  );
}

/* ── password ─────────────────────────────────────────────────────────────── */

function PasswordRow({ trackCredentialChange }: { trackCredentialChange: (p: Promise<Response>) => Promise<Response> }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const short = next.length > 0 && next.length < 8;
  const canSave = current.length > 0 && next.length >= 8 && !busy;

  const reset = () => { setCurrent(''); setNext(''); setError(''); };
  const submit = async () => {
    if (!canSave) return;
    setBusy(true); setError('');
    try {
      // Better Auth change-password. It revokes this session too and sets a new cookie: trackCredentialChange makes
      // requests already in flight wait for it instead of signing out.
      const r = await trackCredentialChange(fetch('/api/auth/change-password', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newPassword: next, currentPassword: current, revokeOtherSessions: true }),
      }));
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.message || ('HTTP ' + r.status));
      }
      reset(); setOpen(false);
      toast.success('Password updated. Your other sessions were signed out.');
    } catch (err) {
      setError(String((err as Error)?.message || err));
    } finally { setBusy(false); }
  };

  return (
    <>
      <SettingsRow title="Password" description="Changing it signs out your other sessions">
        <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>Change</Button>
      </SettingsRow>
      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) reset(); }}>
        <DialogContent title="Change password" description="Your other sessions are signed out when you save."
          actions={
            <>
              <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="accent" onClick={submit} disabled={!canSave} loading={busy}>Update password</Button>
            </>
          }>
          <form className="dx-card-fields" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <Field label="Current password" error={error || undefined}>
              <Input type="password" autoFocus value={current} autoComplete="current-password" placeholder="Your current password"
                onChange={(e) => { setCurrent(e.target.value); setError(''); }} />
            </Field>
            <Field label="New password" help="At least 8 characters." error={short ? 'Use at least 8 characters.' : undefined}>
              <Input type="password" value={next} autoComplete="new-password" placeholder="At least 8 characters" onChange={(e) => setNext(e.target.value)} />
            </Field>
            <button type="submit" hidden aria-hidden tabIndex={-1} />
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/* ── delete account ───────────────────────────────────────────────────────── */

function DeleteAccountRow({ email, onLogout }: { email: string; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const matches = typed.trim().toLowerCase() === email.toLowerCase() && email.length > 0;
  const canDelete = password.length > 0 && matches && !busy;

  const reset = () => { setPassword(''); setTyped(''); setError(''); };
  const submit = async () => {
    if (!canDelete) return;
    setBusy(true); setError('');
    try {
      // Better Auth delete-user: takes the password, destroys the session on success.
      const r = await fetch('/api/auth/delete-user', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.message || ('HTTP ' + r.status));
      }
      toast.success('Account deleted.');
      onLogout();
    } catch (err) {
      setError(String((err as Error)?.message || err));
    } finally { setBusy(false); }
  };

  return (
    <>
      <SettingsRow title="Delete account" description="Permanently removes your account, API keys and memberships">
        <Button variant="danger" size="sm" onClick={() => setOpen(true)}>Delete</Button>
      </SettingsRow>

      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) reset(); }}>
        <DialogContent
          title="Delete your account?"
          description="This permanently removes your account, API keys and organization memberships. Audit and billing records are kept. Sole owner of an organization with other members? Transfer ownership first."
          actions={
            <>
              <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="danger" onClick={submit} disabled={!canDelete} loading={busy}>Delete account</Button>
            </>
          }>
          <form className="dx-card-fields" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <Field label="Current password" error={error || undefined}>
              <Input type="password" autoFocus value={password} autoComplete="current-password" placeholder="Your password"
                onChange={(e) => { setPassword(e.target.value); setError(''); }} />
            </Field>
            <Field label={<>Type <span className="dx-mono-inline">{email}</span> to confirm</>}>
              <Input value={typed} placeholder={email} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} />
            </Field>
            <button type="submit" hidden aria-hidden tabIndex={-1} />
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
