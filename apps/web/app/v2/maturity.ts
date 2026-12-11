// Early access splits by maturity: Beta is in daily use, Alpha is newer and changes more. A plain module, so the
// server-rendered page and the client menu read the same values (a constant exported from a 'use client' file
// reaches a server component as a client reference, not as data).
export const MATURITY: Record<string, 'Beta' | 'Alpha'> = { 'CI/CD Runners': 'Beta', Browsers: 'Beta', Apps: 'Alpha', Workers: 'Alpha' };
