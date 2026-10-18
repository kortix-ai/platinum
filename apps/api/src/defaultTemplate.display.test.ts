import { describe, expect, it } from 'bun:test';
import { DEFAULT_TEMPLATE_ALIAS, defaultImageHash, defaultImageSpec, displayTemplateName } from './defaultTemplate';
import { hashImageSpec } from './api/templates';
import { inlineTemplateName } from './inlineTemplateName';
import { contractedSpecHash, previousSpecHashes } from './guestContract';
import { rowToNeutral } from './compat/core/sandboxService';
import { toE2bSandbox } from './compat/e2b/map';

describe('a default create reports the template the caller asked for', () => {
  it('defaultImageHash is the hash the inline-image path names the default template with', () => {
    expect(defaultImageHash()).toBe(hashImageSpec({ ...defaultImageSpec(), steps: [] }));
    const other = { PT_DEFAULT_IMAGE: 'node:22-slim' } as NodeJS.ProcessEnv;
    expect(defaultImageHash(other)).toBe(hashImageSpec({ ...defaultImageSpec(other), steps: [] }));
  });

  it('the default inline template, in the home region or another, displays as pt-base', () => {
    const h = defaultImageHash();
    expect(displayTemplateName(`inline-${h}`)).toBe(DEFAULT_TEMPLATE_ALIAS);
    expect(displayTemplateName(inlineTemplateName(h, 'us-east', 'eu-west'))).toBe(DEFAULT_TEMPLATE_ALIAS);
  });

  it('a guest-contract build of the default (flags.inline_guest_contract) displays as pt-base too', () => {
    // Dev 2026-10-18: with the flag on, a pt-base create is served `inline-<hash>-g1`, and
    // Daytona `snapshot` / E2B `templateID` echoed that row (compat.daytona_rest_sandbox,
    // compat.native_parity, compat.e2b_py_sdk get_info) — the name templates.ts composes.
    const h = defaultImageHash();
    for (const contract of [1, 2, 13]) {
      const spec = contractedSpecHash(h, contract);
      expect(displayTemplateName(inlineTemplateName(spec, null, 'eu-west'))).toBe(DEFAULT_TEMPLATE_ALIAS);
      expect(displayTemplateName(inlineTemplateName(spec, 'us-east', 'eu-west'))).toBe(DEFAULT_TEMPLATE_ALIAS);
    }
    // ...and every name a create may be served while the current contract builds
    for (const prev of previousSpecHashes(h, 3)) {
      expect(displayTemplateName(inlineTemplateName(prev, 'us-east', 'eu-west'))).toBe(DEFAULT_TEMPLATE_ALIAS);
    }
    const row = { id: 'sbx_01M56YE9M9SGNY6YP6HVN6VS9V', state: 'running', templateName: `inline-${h}-g1`, cpu: 1, ramMb: 1024 };
    const n = rowToNeutral(row);
    expect(n.template).toBe('pt-base');
    expect(toE2bSandbox(n).templateID).toBe('pt-base');
  });

  it('a contract-shaped suffix on some other image keeps its own name', () => {
    expect(displayTemplateName('inline-0123456789abcdef-g1')).toBe('inline-0123456789abcdef-g1');
    expect(displayTemplateName(`inline-${defaultImageHash()}-g0`)).toBe(`inline-${defaultImageHash()}-g0`);
    expect(displayTemplateName(`inline-${defaultImageHash()}-g1-x`)).toBe(`inline-${defaultImageHash()}-g1-x`);
    expect(displayTemplateName(`inline-${defaultImageHash()}-0123abcd-g1`)).toBe(`inline-${defaultImageHash()}-0123abcd-g1`);
  });

  it('every other template keeps its own name', () => {
    expect(displayTemplateName('inline-0123456789abcdef')).toBe('inline-0123456789abcdef');
    expect(displayTemplateName(`inline-${defaultImageHash()}-notahash`)).toBe(`inline-${defaultImageHash()}-notahash`);
    expect(displayTemplateName('kortix-twin')).toBe('kortix-twin');
    expect(displayTemplateName(null)).toBeNull();
  });

  it('Daytona snapshot and E2B templateID echo pt-base, not the inline row (compat.native_parity)', () => {
    const row = { id: 'sbx_01M52S9TRXV9CW12M7JDPYFBC2', state: 'running', templateName: `inline-${defaultImageHash()}`, cpu: 1, ramMb: 1024 };
    const n = rowToNeutral(row);
    expect(n.template).toBe('pt-base');
    expect(toE2bSandbox(n).templateID).toBe('pt-base');
  });
});
