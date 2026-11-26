'use client';

import { useEffect, useState, type ComponentType, type FormEvent } from 'react';
import { CopySimple as Copy, ArrowClockwise as RefreshCw, MagnifyingGlass as Search } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/field';

interface UserAgentRow {
  fingerprint: string;
  rawUserAgent: string;
  firstSeen: string;
  lastSeen: string;
  observationCount: string;
}

interface UserAgentsPage {
  rows: UserAgentRow[];
  offset: number;
  limit: number;
  has_more: boolean;
  total: number;
  total_exact: false;
}

function isUserAgentsPage(value: unknown): value is UserAgentsPage {
  if (!value || typeof value !== 'object'
    || !('rows' in value) || !Array.isArray(value.rows)
    || !('offset' in value) || typeof value.offset !== 'number' || !Number.isSafeInteger(value.offset) || value.offset < 0
    || !('limit' in value) || typeof value.limit !== 'number' || !Number.isSafeInteger(value.limit) || value.limit < 1
    || !('total' in value) || typeof value.total !== 'number' || !Number.isSafeInteger(value.total) || value.total < 0
    || !('has_more' in value) || typeof value.has_more !== 'boolean'
    || !('total_exact' in value) || value.total_exact !== false) return false;
  return value.rows.every((row: unknown) => !!row && typeof row === 'object'
    && 'fingerprint' in row && typeof row.fingerprint === 'string'
    && 'rawUserAgent' in row && typeof row.rawUserAgent === 'string'
    && 'firstSeen' in row && typeof row.firstSeen === 'string'
    && 'lastSeen' in row && typeof row.lastSeen === 'string'
    && 'observationCount' in row && typeof row.observationCount === 'string');
}

interface PagerProps {
  total: number;
  offset: number;
  limit: number;
  has_more: boolean;
  rows: number;
  totalExact: boolean;
  onOffset: (offset: number) => void;
  onLimit: (limit: number) => void;
  sizes: number[];
}

interface UserAgentsViewProps {
  token: string;
  apiJSON: (path: string, token: string) => Promise<unknown>;
  Pager: ComponentType<PagerProps>;
}

interface Query {
  q: string;
  email: boolean;
  offset: number;
  limit: number;
  revision: number;
}

interface Result {
  key: string;
  page: UserAgentsPage | null;
  error: string | null;
}

function RawUserAgent({ raw }: { raw: string }) {
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(raw);
      setCopyStatus('Copied full header.');
    } catch {
      setCopyStatus('Copy unavailable. Select and copy the full text below.');
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => void copy()} aria-label="Copy full User-Agent">
          <Copy className="h-3 w-3" strokeWidth={1.5} />
          <span>Copy</span>
        </Button>
        {copyStatus && <span role="status" className="text-[11px] text-zinc-500">{copyStatus}</span>}
      </div>
      <pre
        tabIndex={0}
        aria-label="Full raw User-Agent"
        className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono text-xs text-zinc-200 select-text"
      >{raw}</pre>
      {raw === '' && <span className="text-xs text-zinc-500">Empty header value</span>}
    </div>
  );
}

export default function UserAgentsView({ token, apiJSON, Pager }: UserAgentsViewProps) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState<Query>({ q: '', email: false, offset: 0, limit: 50, revision: 0 });
  const [result, setResult] = useState<Result | null>(null);
  const params = new URLSearchParams({ limit: String(query.limit), offset: String(query.offset) });
  if (query.q !== '') params.set('q', query.q);
  if (query.email) params.set('email', '1');
  const path = `/internal/admin/user-agents.json?${params}`;
  const key = JSON.stringify([token, path, query.revision]);
  // A changed filter/page hides the old result immediately, before the effect
  // starts. Its cleanup also prevents an older response from replacing it.
  const current = result?.key === key ? result : null;
  const loading = current === null;
  const page = current?.page;

  useEffect(() => {
    let active = true;
    void apiJSON(path, token).then(
      (data) => {
        if (!active) return;
        if (!isUserAgentsPage(data)) {
          setResult({ key, page: null, error: 'The server returned an invalid User-Agent page' });
          return;
        }
        setResult({ key, page: data, error: null });
      },
      (error: unknown) => {
        if (active) setResult({ key, page: null, error: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => { active = false; };
  }, [apiJSON, path, token, key]);

  useEffect(() => {
    const refresh = () => setQuery((previous) => ({ ...previous, revision: previous.revision + 1 }));
    window.addEventListener('pt:admin-refresh', refresh);
    return () => window.removeEventListener('pt:admin-refresh', refresh);
  }, []);

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setQuery((previous) => ({ ...previous, q: search, offset: 0, revision: previous.revision + 1 }));
  };

  return (
    <div className="min-w-0">
      <div className="space-y-3 border-b border-zinc-800 p-3">
        <p className="text-xs text-zinc-500">
          Raw User-Agent headers sent by clients, newest observation first. All headers are shown by default,
          including those without an email address. No account lookup or identity enrichment.
        </p>
        <form onSubmit={submitSearch} className="flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1 basis-64">
            <span className="label">Search raw User-Agent</span>
            <span className="search-wrap block">
              <Search aria-hidden="true" />
              <Input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Literal substring, case-insensitive"
              />
            </span>
          </label>
          <Button type="submit" variant="secondary">Search</Button>
          <Button
            variant="secondary"
            disabled={loading}
            onClick={() => setQuery((previous) => ({ ...previous, revision: previous.revision + 1 }))}
          >
            <RefreshCw className="h-3 w-3" strokeWidth={1.5} />
            Refresh
          </Button>
        </form>
        <label className="flex items-start gap-2 text-xs text-zinc-300">
          <input
            type="checkbox"
            checked={query.email}
            onChange={(event) => {
              const email = event.target.checked;
              setQuery((previous) => ({ ...previous, q: search, email, offset: 0, revision: previous.revision + 1 }));
            }}
            className="mt-0.5 shrink-0"
            aria-describedby="user-agents-email-hint"
          />
          Only headers containing email-like text
        </label>
        <p id="user-agents-email-hint" className="text-[11px] text-zinc-500">
          Matches text in the header only; it does not verify an email address or identify an account.
        </p>
        {query.q !== '' && <p className="break-words [overflow-wrap:anywhere] text-xs text-zinc-500">Applied search: <span className="font-mono text-zinc-300">{query.q}</span></p>}
      </div>

      <div aria-busy={loading}>
        {loading ? (
          <div role="status" className="p-4 text-xs text-zinc-500">Loading User-Agent headers…</div>
        ) : current?.error ? (
          <div role="alert" className="break-words p-4 text-xs text-red-400">Could not load User-Agent headers: {current.error}. Use Refresh to retry.</div>
        ) : page && page.rows.length === 0 ? (
          <div role="status" className="p-4 text-xs text-zinc-500">
            {query.offset > 0 ? 'No headers on this page. Go to the previous page or refresh.' : 'No User-Agent headers match these filters.'}
          </div>
        ) : page ? (
          <div className="table-scroll is-prose" role="region" aria-label="User-Agent headers table" tabIndex={0}>
            <table className="data-table w-full min-w-[40rem] table-fixed">
              <thead>
                <tr>
                  <th scope="col" className="w-1/2">Raw User-Agent</th>
                  <th scope="col" className="w-[14%]">Observations</th>
                  <th scope="col" className="w-[18%]">First seen</th>
                  <th scope="col" className="w-[18%]">Last seen</th>
                </tr>
              </thead>
              <tbody>
                {page.rows.map((row) => (
                  <tr key={row.fingerprint}>
                    <td className="align-top"><RawUserAgent key={row.rawUserAgent} raw={row.rawUserAgent} /></td>
                    <td className="align-top break-all font-mono tabular-nums text-zinc-300">{row.observationCount}</td>
                    <td className="align-top break-words text-zinc-500"><time dateTime={row.firstSeen}>{row.firstSeen}</time></td>
                    <td className="align-top break-words text-zinc-500"><time dateTime={row.lastSeen}>{row.lastSeen}</time></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
      {page && (
        <Pager
          total={page.total}
          offset={page.offset}
          limit={page.limit}
          has_more={page.has_more}
          rows={page.rows.length}
          totalExact={false}
          sizes={[25, 50, 100]}
          onOffset={(offset) => setQuery((previous) => ({ ...previous, offset }))}
          onLimit={(limit) => setQuery((previous) => ({ ...previous, limit, offset: 0 }))}
        />
      )}
    </div>
  );
}
