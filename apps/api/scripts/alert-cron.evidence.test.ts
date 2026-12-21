import { expect, mock, test } from 'bun:test';

// Exercise the real Better Stack adapter; no telemetry leaves this process.
const captured: any[] = [];
let flushed = 0;
mock.module('../src/observability', () => ({
  initObservability() {}, observabilityEnabled: () => true,
  captureMessage: (...args: any[]) => captured.push(args),
  flushSentry: async () => { flushed++; }, unfiltered: (s: string) => s,
}));
const { raiseAlerts, formatPayload, alertFingerprint } = await import('./alert-cron');

test('probe evidence reaches both transports without changing regional grouping', async () => {
  const evidence = [{ sandboxId: 'sbx_synthetic', hostId: 'host_synthetic', misses: 53,
    sampleAt: '2026-12-14T12:00:00Z', unreadySince: null }];
  const alert = { key: 'guest_unreachable', severity: 'critical' as const, count: 1,
    message: '1 synthetic guest unanswered', evidence };
  for (const scope of [{ region: 'eu-west', home: true }, { region: 'us-east', home: false }]) {
    await raiseAlerts([alert], scope);
    const [message, level, context] = captured.at(-1);
    expect(context.evidence).toEqual(evidence);
    expect(context.region).toBe(scope.region);
    expect(level).toBe('error');
    expect(message).toBe(alertFingerprint({ ...alert, evidence: undefined }, scope));
    expect(message).not.toContain('sbx_synthetic');
  }
  expect(flushed).toBe(2);
  expect(formatPayload([alert], 'cp_synthetic', '2026-12-14T12:00:00Z').alerts[0].evidence).toEqual(evidence);
  await raiseAlerts([{ ...alert, evidence: undefined }]);
  expect(captured.at(-1)[2]).not.toHaveProperty('evidence');
});

test('aggregate refusal evidence reaches both regional transports without changing grouping', async () => {
  const denialEvidence = [{ category: 'no_capacity' as const, status: 'error' as const, resource: 'ram' as const,
    pool: 'dedicated' as const, fallback: 'any' as const, count: 2 }];
  const alert = { key: 'user_denied', severity: 'critical' as const, count: 2, message: '2 requests refused', denialEvidence };
  for (const scope of [{ region: 'eu-west', home: true }, { region: 'us-east', home: false }]) {
    await raiseAlerts([alert], scope);
    const [message, level, context] = captured.at(-1);
    expect(context.denialEvidence).toEqual(denialEvidence);
    expect(context.region).toBe(scope.region);
    expect(level).toBe('error');
    expect(message).toBe(alertFingerprint({ ...alert, denialEvidence: undefined }, scope));
  }
  expect(formatPayload([alert], 'cp_synthetic', '2026-12-21T12:00:00Z').alerts[0].denialEvidence).toEqual(denialEvidence);
  await raiseAlerts([{ ...alert, denialEvidence: undefined }]);
  expect(captured.at(-1)[2]).not.toHaveProperty('denialEvidence');
});
