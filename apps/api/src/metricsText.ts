/**
 * Joins the sections of the /metrics body into one exposition text. Every
 * section ends on a newline of its own, so the next section's first line can
 * never run into the previous one's last sample.
 *
 * Why: #4654 pushed the deprecated-volume-call block after the handler's
 * trailing '' line, and the runners' text was appended straight after it, so
 * the block's last sample read `...files"} 0# HELP platinum_runner_job_queue_seconds ...`
 * (Dev, 2026-12-19): no Prometheus reader parses that line, and the release
 * gate's meta.metrics_admin_only check refuses it.
 */
export function joinMetricsText(...sections: string[]): string {
  return sections
    .filter((s) => s !== '')
    .map((s) => (s.endsWith('\n') ? s : `${s}\n`))
    .join('');
}
