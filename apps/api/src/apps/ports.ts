// The ports of an app beside its main one, by name: { "admin": 9000 }. The app answers on each at
//
//   <slug>--<name>.<apps domain>
//
// to whom it lets in on the main one (sandboxProxy.ts lookupAppRoute). The port
// belongs to the release, as the main one does (ReleaseConfig.ports).
import { z } from 'zod';
import { appAuthority, appScheme, appsDomain } from '../appDomain';
import { isPreviewSlug } from './previewName';
import type { AppSource } from './schema';

const LABEL_MAX = 63;
export const portLabel = (slug: string, name: string): string => `${slug}--${name}`;

/** Null or {}: none. */
export const PortsZ = z.record(z.string(), z.number().int().min(1).max(65535)).superRefine((ports, ctx) => {
  const names = Object.keys(ports), no = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (names.length > 1) no('at most one port beside the main one');
  else if (names[0] !== undefined && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(names[0])) no('the name of a port is part of its address: lowercase letters and digits, with single hyphens between them');
}).nullable().optional();

export const portsIn = (ports: Record<string, number> | null | undefined): Record<string, number> | null => (ports && Object.keys(ports).length ? ports : null);

/**
 * Where the app answers on each. A preview has the ports of the app it was made from and a longer name: a port whose
 * address would be longer than an address can be has none there.
 */
export function portUrls(a: { slug: string; ports: Record<string, number> | null }): Record<string, string> {
  if (!appsDomain()) return {};
  return Object.fromEntries(Object.keys(a.ports ?? {}).map((name) => [name, portLabel(a.slug, name)] as const)
    .filter(([, label]) => label.length <= LABEL_MAX).map(([name, label]) => [name, `${appScheme()}://${appAuthority(label)}/`]));
}

/** What the app's VMs are told of them: PT_APP_URL_ADMIN, without the slash at the end, for its program to link to. */
export const portVars = (a: Parameters<typeof portUrls>[0]): Record<string, string> =>
  Object.fromEntries(Object.entries(portUrls(a)).map(([name, url]) => [`PT_APP_URL_${name.toUpperCase().replaceAll('-', '_')}`, url.slice(0, -1)]));

/** Why an app cannot have these ports; null when it can. That no other app has the name of one is asked apart (api/apps.ts slugTaken). */
export function portsRefusal(a: { slug: string; source: Pick<AppSource, 'kind'>; port: number; ports: Record<string, number> | null }): { error: string; code: string } | null {
  const no = (error: string) => ({ error, code: 'port_refused' });
  for (const [name, port] of Object.entries(a.ports ?? {})) {
    const label = portLabel(a.slug, name);
    if (a.source.kind === 'static') return no(`a static site answers at one address; take '${name}' off its ports first`);
    if (port === a.port) return no(`${port} is the app's main port already; '${name}' has to be another one`);
    if (label.length > LABEL_MAX) return no(`'${label}' would be the address of '${name}', and is ${label.length} characters long; at most ${LABEL_MAX} fit, so ${LABEL_MAX - a.slug.length - 2 > 0 ? `take a name of at most ${LABEL_MAX - a.slug.length - 2}` : 'an app with this name has no room for one'}`);
    // Browsers read a name that starts so as one written in another alphabet.
    if (label.startsWith('xn--')) return no(`an app whose name is '${a.slug}' cannot have another port: 'xn--' starts the names of other alphabets`);
    if (isPreviewSlug(label)) return no(`a name that ends like pr-12-1a2b3c4d is kept for the preview of a pull request; pick another than '${name}'`);
  }
  return null;
}
