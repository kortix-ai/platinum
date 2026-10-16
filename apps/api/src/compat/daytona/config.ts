// GET /api/daytona/config — the deployment config the Daytona SDKs read.
//
// Both SDKs fetch it before Sandbox.getMetrics() to find `analyticsApiUrl`;
// when that is absent they fall back to GET /sandbox/{id}/telemetry/metrics,
// which this surface serves. A 404 here made getMetrics() throw before ever
// reaching the fallback (giga C8, 2026-10-16).
//
// The Python client validates the body against its DaytonaConfiguration model,
// so every field that model requires is present. Each value is either known
// (toolbox URL, default template, archive cap) or a plain "none": Platinum has
// no Daytona dashboard, OIDC issuer, announcements or maintenance mode to report.
// No secret and nothing tenant-specific, so like Daytona's own it needs no key.

import { defaultTemplateName } from '../../defaultTemplate';
import { toolboxBase } from './router';

const MAX_AUTO_ARCHIVE_DAYS = 365;   // native auto_archive_days cap (api/sandboxes.ts)

export function daytonaConfig(c: any) {
  return c.json({
    version: process.env.PT_SOURCE_VERSION || 'platinum',
    oidc: { issuer: '', clientId: '', audience: '', provider: 'none' },
    linkedAccountsEnabled: false,
    announcements: {},
    // Preview URLs are per port and per region (GET /sandbox/{id}/ports/{port}/preview-url),
    // so no single template is true for every sandbox.
    proxyTemplateUrl: '',
    proxyToolboxUrl: toolboxBase(c),
    defaultSnapshot: defaultTemplateName(),
    dashboardUrl: '',
    maxAutoArchiveInterval: MAX_AUTO_ARCHIVE_DAYS * 1440,
    maintananceMode: false,   // sic: the Daytona field name
    environment: process.env.PT_ENV || 'production',
  });
}
