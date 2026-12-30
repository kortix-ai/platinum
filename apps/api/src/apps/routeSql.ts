// Which VMs answer for an app, asked by a name of it: its slug, or a custom
// domain of its own. One text, so that the two can never disagree about what
// serves, and the certificate ask (domainTls.ts) goes by the same.
//
// Each is a tagged template with one value, the name: `sql(ROUTES_BY_SLUG, slug)`.
// Not a fragment in a fragment: the client of db/client.ts does not nest them.

const template = (text: string): TemplateStringsArray => {
  const parts = text.split('$name');
  return Object.assign(parts, { raw: parts });
};

/** state.ts byRows, in the names used here. */
const BY_ROWS = '(COALESCE(rt.per_vm, false) AND EXISTS (SELECT 1 FROM app_vms w WHERE w.app_id = c.id AND w.deployment_id = c.current_deployment_id))';

const ARCHIVED = 'EXISTS (SELECT 1 FROM org_tombstones ot WHERE ot.org_id = c.org_id)';

/**
 * The apps that hold the name, first those with a VM, or a static site, to answer with (`serves`). Two are enough to
 * see that there is more than one, whatever each has: their VMs come after.
 *
 * by_rows: app_vms says what serves, as it does for an app with several VMs, and only for the release that is live.
 * An app with one has it on its own row (apps/vms.ts, WHO DECIDES), and so has one whose
 * live release has no row.
 *
 * One with neither is here while it should have: a release of it is live, and its owner did not stop it. It lost its
 * VM and is given another (apps/monitor.ts), and until then its addresses say so. It must not make another's name
 * ambiguous (sandboxProxy.ts queryAppRoute). A VM stops when its org is archived; files have nothing to stop, so the
 * route does.
 *
 * An app with access `none` has no address: its names lead nowhere, as if no app had them.
 *
 * OFFSET 0 has Postgres work `serves` out once, not at each place that names it.
 */
const claimants = (from: string, named: string, also = ''): string => `
  SELECT * FROM (
    SELECT c.*${also}, ${BY_ROWS} AS by_rows,
           (EXISTS (SELECT 1 FROM sandboxes x WHERE x.org_id = c.org_id AND x.deleted_at IS NULL
              AND x.id = ANY(CASE WHEN ${BY_ROWS} THEN ARRAY(SELECT y.sandbox_id FROM app_vms y WHERE y.app_id = c.id AND y.state = 'serving' AND y.deployment_id = c.current_deployment_id) ELSE ARRAY[c.current_sandbox_id] END))
            OR (c.current_sandbox_id IS NULL AND EXISTS (SELECT 1 FROM app_deployments z WHERE z.id = c.current_deployment_id AND z.site_id IS NOT NULL)
                AND NOT ${ARCHIVED})) AS serves
      FROM ${from}
      LEFT JOIN app_runtime rt ON rt.app_id = c.id
     WHERE ${named} AND c.deleted_at IS NULL AND c.access_mode <> 'none'
    OFFSET 0) c
   WHERE c.serves OR (c.current_deployment_id IS NOT NULL AND c.stopped_at IS NULL AND NOT ${ARCHIVED})
   ORDER BY c.serves DESC, c.id LIMIT 2`;
const BY_SLUG = claimants('apps c', 'lower(c.slug) = lower($name)');
// With where the domain sends its visitors: a domain of the same app that serves, and sends them no further.
const BY_HOSTNAME = claimants(`app_custom_domains cd JOIN apps c ON c.id = cd.app_id AND c.org_id = cd.org_id
      LEFT JOIN app_custom_domains t ON t.id = cd.redirect_to AND t.app_id = cd.app_id AND t.status IN ('verified', 'active') AND t.redirect_to IS NULL`,
  "cd.hostname = $name AND cd.status IN ('verified', 'active')", ', t.hostname AS redirect_to');

/** One row for each VM of them that serves, or for the static site; without either, sbx_id and site_id are null. */
const vmsOf = (apps: string, also = ''): TemplateStringsArray => template(`
  SELECT s.id AS sbx_id, h.public_ip AS public_ip, s.state AS state,
         s.internal_ip AS internal_ip, a.org_id AS org_id, s.created_by AS user_id,
         (COALESCE(o.metadata->>'internal', '') = 'true') AS internal_org,
         s.deleted_at AS deleted_at,
         -- The port of the release the VM runs: an edited app.port is the next one's.
         COALESCE((d.config->>'port')::int, a.port) AS app_port, d.config->'ports' AS app_ports, d.seq AS release,
         (a.stopped_at IS NOT NULL) AS app_stopped, a.sleep_after_minutes AS app_sleep,
         a.id AS app_id, a.access_mode AS access_mode, a.access_secret_enc AS access_secret_enc,
         h.metadata->'edgeTls' AS edge_tls,
         -- As POST /v1/sandboxes/:id/resume judges it: a VM that sleeps there is started on another host.
         (h.state <> 'ready' OR h.last_heartbeat < now() - interval '30 seconds') AS host_unavailable,
         CASE WHEN s.id IS NULL THEN d.site_id END AS site_id, COALESCE((d.source->>'spa')::boolean, false) AS spa${also},
         -- A VM that waits for its turn to restart serves as before until it comes.
         COALESCE(v.unhealthy_since IS NULL AND (v.health = 'healthy' OR v.restart = 'cold'), false) AS well
    FROM (${apps}) a
    LEFT JOIN app_vms v ON a.by_rows AND v.app_id = a.id AND v.deployment_id = a.current_deployment_id AND v.state = 'serving' AND v.sandbox_id IS NOT NULL
    LEFT JOIN sandboxes s ON s.id = CASE WHEN a.by_rows THEN v.sandbox_id ELSE a.current_sandbox_id END AND s.org_id = a.org_id AND s.deleted_at IS NULL
    LEFT JOIN app_deployments d ON d.id = COALESCE(v.deployment_id, a.current_deployment_id)
    LEFT JOIN hosts h ON h.id = s.host_id
    LEFT JOIN bauth_organization o ON o.id = a.org_id
   WHERE s.id IS NOT NULL OR (a.current_sandbox_id IS NULL AND d.site_id IS NOT NULL) OR NOT a.serves`);

export const ROUTES_BY_SLUG = vmsOf(BY_SLUG);
export const ROUTES_BY_HOSTNAME = vmsOf(BY_HOSTNAME, ', a.redirect_to');
/** The org whose app answers on a custom domain: the one a certificate for it would be for. */
export const ORG_BY_HOSTNAME = template(`SELECT a.org_id FROM (${BY_HOSTNAME}) a WHERE a.serves LIMIT 1`);
