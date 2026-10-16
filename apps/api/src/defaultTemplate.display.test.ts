import { describe, expect, it } from 'bun:test';
import { DEFAULT_TEMPLATE_ALIAS, defaultImageHash, defaultImageSpec, displayTemplateName } from './defaultTemplate';
import { hashImageSpec } from './api/templates';
import { inlineTemplateName } from './inlineTemplateName';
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
