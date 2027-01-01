// platinum.dev/changelog: what shipped, newest first, grouped by week. A typed list rather than a Markdown collection:
// entries are a title, two sentences and a link, so TypeScript checks every field and test/changelog.test.ts checks
// every link against the docs on disk, with no build step to add.
//
// Rules for an entry: only a change that is merged, promoted to prod and visible to users; never a
// change behind a flag or a private beta. One plain title, at most two short sentences, the PR numbers it came from,
// and the docs page that explains it when one exists. No hype words, no exclamation marks.

export type ChangeKind = 'New' | 'Improved' | 'Fixed';

export type Change = {
  /** The day it reached production, YYYY-MM-DD (the merge day on prod). */
  date: string;
  kind: ChangeKind;
  /** The product or area, as the docs name it. */
  area: string;
  /** Plain text; `backticks` mark code. */
  title: string;
  body: string;
  /** Pull requests on the Platinum repository. */
  prs: number[];
  /** Where to read more: a docs page (with an anchor) or a site page. */
  link?: { href: string; label: string };
};

export const CHANGES: Change[] = [
  {
    date: '2026-12-14', kind: 'New', area: 'Volumes', title: 'Volumes are Drives or Disks.',
    body: 'A Drive is one live file system that many sandboxes read and write at once, and new volumes are Drives unless you ask for a Disk. A Disk gives each sandbox its own copy and moves changes between mounts as commits.',
    prs: [3585, 3693, 4398, 4538, 4539, 4540, 4541], link: { href: '/docs/volumes#pick-a-type', label: 'Pick a type' },
  },
  {
    date: '2026-12-14', kind: 'New', area: 'Volumes', title: 'Branch a Drive in the dashboard.',
    body: 'Start a branch from a Drive\'s latest files or a saved version, without copying the data. The volume\'s Branches tab lists the whole family.',
    prs: [4507], link: { href: '/docs/volumes-branches', label: 'Branch a volume' },
  },
  {
    date: '2026-12-14', kind: 'Improved', area: 'SDKs', title: 'The SDKs call a sandbox\'s region directly.',
    body: 'Calls about a sandbox or browser in `us-east` go straight to that region\'s API host. A create that names no region goes there too, once the client has seen where creates land.',
    prs: [4266, 4371, 4526, 4559], link: { href: '/docs/regions#use-one-client-for-every-region', label: 'Use one client for every region' },
  },
  {
    date: '2026-12-13', kind: 'New', area: 'Volumes', title: 'Mount a volume on your own machine.',
    body: '`pt vol mount` mounts a volume as a folder on Linux or macOS, from `@platinum-dev/cli` 0.11.0. A Drive mounts read-write and shows changes from sandboxes within seconds.',
    prs: [4320, 4321, 4510], link: { href: '/docs/volumes-mount', label: 'Mount on your machine' },
  },
  {
    date: '2026-12-12', kind: 'New', area: 'Volumes', title: 'Convert a volume between a Disk and a Drive.',
    body: 'A Disk becomes a Drive in place and keeps its id, name, size, mount paths and history. Running sandboxes switch over without a restart.',
    prs: [4254, 4399, 4400], link: { href: '/docs/volumes#convert-between-a-disk-and-a-drive', label: 'Convert a volume' },
  },
  {
    date: '2026-12-11', kind: 'New', area: 'Dashboard', title: 'The Usage page shows your next tier.',
    body: 'Owners and admins see the next tier\'s limits and what the organization still needs to reach it.',
    prs: [4423, 4426], link: { href: '/docs/billing#sandbox-limits', label: 'Tiers and limits' },
  },
  {
    date: '2026-12-11', kind: 'New', area: 'Site', title: 'A public list of subprocessors.',
    body: 'The subprocessors page lists the companies that process data for Platinum.',
    prs: [4446], link: { href: '/subprocessors', label: 'Subprocessors' },
  },
  {
    date: '2026-12-11', kind: 'Fixed', area: 'Sandboxes', title: 'Large file writes are faster and fit small sandboxes.',
    body: 'A large write\'s parts reach the sandbox while they upload, not after. Joining a large file no longer runs a 512 MB sandbox out of memory.',
    prs: [4458, 4466], link: { href: '/docs/filesystem#read-and-write', label: 'Read and write files' },
  },
  {
    date: '2026-12-10', kind: 'New', area: 'Volumes', title: 'S3 settings, scoped credentials and public objects.',
    body: 'Set CORS, lifecycle and upload rules on a volume\'s bucket, and mint S3 credentials for one volume only. Set `public_read` to let anyone read its objects by URL without a key.',
    prs: [4322, 4422, 4489, 4490, 4495, 4511, 4522], link: { href: '/docs/volumes-s3#set-cors-lifecycle-and-upload-rules', label: 'S3 settings' },
  },
  {
    date: '2026-12-10', kind: 'Improved', area: 'Billing', title: 'Higher tiers, and no card needed to reach one.',
    body: 'Tiers rise as your organization pays, with no saved card required. The ladder gains a $100 step and a t5 tier.',
    prs: [4419], link: { href: '/docs/billing#sandbox-limits', label: 'Tiers and limits' },
  },
  {
    date: '2026-12-10', kind: 'Fixed', area: 'SDKs', title: 'A create is never sent twice after a 503.',
    body: 'When the API saved a create but answered 503, the SDKs no longer send it again. `resume()` returns once the sandbox runs, and `files.write()` takes a file of any size.',
    prs: [4117, 4377], link: { href: '/docs/sdk/typescript', label: 'TypeScript SDK' },
  },
  {
    date: '2026-12-09', kind: 'Improved', area: 'Docs', title: 'A more complete API reference.',
    body: 'Public endpoints carry summaries and request and response schemas, and the Billing API is listed. Sandboxes come first, and fields the API ignores are gone.',
    prs: [3528, 4355, 4357, 4358, 4359, 4381], link: { href: '/docs', label: 'Docs' },
  },
  {
    date: '2026-12-08', kind: 'Improved', area: 'Volumes', title: 'Bucket imports scale and resume.',
    body: 'Connecting a bucket to a volume no longer stops at 10,000 objects or 10 GiB. An import reads the bucket a page at a time and resumes from its checkpoint.',
    prs: [4325, 4555], link: { href: '/docs/volumes-buckets', label: 'Bring your own bucket' },
  },
  {
    date: '2026-12-07', kind: 'New', area: 'Runners', title: 'Runners for any CI.',
    body: 'Start a fresh Ubuntu runner VM with one API call, `pt runner`, the SDKs or MCP, and keep its caches when the build passes. GitLab CI and Buildkite integrations are ready, and CI jobs log in with OIDC instead of a stored key.',
    prs: [4036, 4038, 4041, 4044, 4251], link: { href: '/docs/runners-any-ci', label: 'Runners for any CI' },
  },
  {
    date: '2026-12-07', kind: 'New', area: 'Dashboard', title: 'A setup prompt for your coding agent.',
    body: 'A new account gets one prompt to paste into its coding agent, which signs in with `pt login`. The Inference tab is now called AI Gateway.',
    prs: [4303], link: { href: '/docs/cli#authenticate', label: 'Authenticate the CLI' },
  },
  {
    date: '2026-12-07', kind: 'Fixed', area: 'Webhooks', title: 'A manual retry goes first.',
    body: 'A delivery you retry by hand is sent before the automatic backlog. One webhook\'s backlog no longer holds up the others.',
    prs: [4258, 4311], link: { href: '/docs/webhooks#retry-a-delivery-by-hand', label: 'Retry a delivery' },
  },
  {
    date: '2026-12-07', kind: 'Fixed', area: 'Secrets', title: 'Secret changes reach the next command.',
    body: 'Attaching or detaching a placeholder secret on a running sandbox takes effect for the next command.',
    prs: [4230], link: { href: '/docs/secrets#change-the-secrets-on-a-running-sandbox', label: 'Change secrets on a running sandbox' },
  },
  {
    date: '2026-12-07', kind: 'Fixed', area: 'Browsers', title: 'The browser API answers with an error code, not 502 or 504.',
    body: 'Every failure carries a code you can act on, and idempotent requests keep the SDKs\' retry.',
    prs: [4171], link: { href: '/docs/browsers#errors', label: 'Browser errors' },
  },
  {
    date: '2026-12-06', kind: 'New', area: 'Browsers', title: 'Keep a browser profile up to date.',
    body: 'With `persist: true`, a browser saves its profile at every stop. Load a saved profile into a running browser, and limit a live link to the origins you list.',
    prs: [3994], link: { href: '/docs/browsers-profiles#keep-a-profile-up-to-date', label: 'Keep a profile up to date' },
  },
  {
    date: '2026-12-06', kind: 'New', area: 'Volumes', title: 'Save several file changes as one version.',
    body: 'One upload can remove paths and write files in a single commit. Pass `base_id` to save only if nobody changed the volume since you read it; otherwise the commit answers 409 `head_moved`.',
    prs: [4019, 4027], link: { href: '/docs/volumes-files#save-several-changes-as-one-version', label: 'Save several changes' },
  },
  {
    date: '2026-12-06', kind: 'New', area: 'Volumes', title: 'Retention, redaction and notes for volume history.',
    body: 'Set how long a Disk keeps its versions, and redact files out of past versions. A commit can record who it was written for and why.',
    prs: [3899, 3919, 4026], link: { href: '/docs/volumes-history', label: 'Volume history' },
  },
  {
    date: '2026-12-06', kind: 'Fixed', area: 'Browsers', title: 'Uploads to a page up to 100 MiB.',
    body: 'Large uploads go up in parts, and multipart uploads no longer hang.',
    prs: [4180], link: { href: '/docs/browsers-files#upload-a-file-to-a-page', label: 'Upload a file' },
  },
  {
    date: '2026-12-06', kind: 'Fixed', area: 'Browsers', title: 'A browser is billed from its hand-out.',
    body: 'Billing starts when the create hands the browser to you. A create that fails costs nothing.',
    prs: [4163], link: { href: '/docs/browsers#billing', label: 'Browser billing' },
  },
  {
    date: '2026-12-05', kind: 'New', area: 'Sandboxes', title: 'Give a sandbox a hard lifetime.',
    body: '`pt sandbox create --ttl` or `ttl_seconds` sets a lifetime from 60 s to 24 h, and `pt sandbox ttl` changes it. The sandbox is deleted, not stopped, at its end.',
    prs: [4043], link: { href: '/docs/cli#manage-sandboxes', label: 'Manage sandboxes' },
  },
  {
    date: '2026-12-05', kind: 'New', area: 'Runners', title: '3,000 free runner minutes a month.',
    body: 'Every month, Platinum credits back what your runners cost, up to the price of 3,000 `2vcpu` minutes.',
    prs: [4037], link: { href: '/docs/runners-any-ci#billing', label: 'Runner billing' },
  },
  {
    date: '2026-12-05', kind: 'New', area: 'Browsers', title: 'Open a page at create.',
    body: 'Pass `start_url` and the browser comes back already on that page.',
    prs: [4056], link: { href: '/docs/browsers#open-a-page-at-create', label: 'Open a page at create' },
  },
  {
    date: '2026-12-05', kind: 'Improved', area: 'Dashboard', title: 'Drive a browser from the dashboard.',
    body: 'New browser opens a panel with every create option, and a click takes control in a full-size view. Each browser shows how long it took to start, with the median above the list.',
    prs: [3715, 3907, 3944, 4016], link: { href: '/docs/browsers#watch-a-browser-in-the-dashboard', label: 'Watch a browser' },
  },
  {
    date: '2026-12-04', kind: 'New', area: 'Browsers', title: 'Console events.',
    body: '`console_events: true` sends a page\'s console calls and uncaught errors to your CDP client. It is off by default, so pages cannot tell a client is attached.',
    prs: [3968], link: { href: '/docs/browsers#console-events', label: 'Console events' },
  },
  {
    date: '2026-12-04', kind: 'New', area: 'Python SDK', title: 'browser-use on a Platinum browser.',
    body: 'Run a browser-use agent against a Platinum browser with `platinum.browser_use`, and keep it signed in with a saved profile.',
    prs: [3927], link: { href: '/docs/frameworks/browser-use', label: 'browser-use' },
  },
  {
    date: '2026-12-04', kind: 'Improved', area: 'Docs', title: 'The docs sidebar groups pages by kind.',
    body: 'Sandboxes, work inside a sandbox, templates and volumes, guides, SDKs and organization pages each have their own group.',
    prs: [3890, 3953], link: { href: '/docs', label: 'Docs' },
  },
  {
    date: '2026-12-04', kind: 'Fixed', area: 'Browsers', title: 'Connecting wakes a paused browser.',
    body: 'A CDP connection or an MCP browser tool wakes a paused browser instead of failing with 502.',
    prs: [3948, 3949], link: { href: '/docs/browsers-manage#pause-and-resume-a-browser', label: 'Pause and resume' },
  },
  {
    date: '2026-12-04', kind: 'Fixed', area: 'AI Gateway', title: '`usage` holds the OpenAI fields and the cost.',
    body: 'A response\'s `usage` carries the OpenAI keys plus `cost`, what the request cost in USD.',
    prs: [3985], link: { href: '/docs/inference#read-your-usage', label: 'AI Gateway' },
  },
  {
    date: '2026-12-03', kind: 'New', area: 'Browsers', title: 'Fingerprints, proxies, headful browsers and Web Bot Auth.',
    body: 'Set a browser\'s fingerprint, route it through your own proxy or the managed residential one, or run it headful. Sign its requests with Web Bot Auth using your organization\'s own keys.',
    prs: [3873, 3921], link: { href: '/docs/browsers-identity', label: 'Browser identity' },
  },
  {
    date: '2026-12-03', kind: 'New', area: 'Browsers', title: 'Restricted CDP.',
    body: 'With `cdp_access: "restricted"`, an agent drives every page but cannot export cookies or stored credentials. Full access stays the default.',
    prs: [3914], link: { href: '/docs/browsers#restricted-cdp', label: 'Restricted CDP' },
  },
  {
    date: '2026-12-03', kind: 'New', area: 'Browsers', title: 'Live links and hand-off to a person.',
    body: 'A live link shows a browser\'s screen to someone who does not have its CDP URL. A hand-off gives a person control for a login or a 2FA code while the agent waits.',
    prs: [3924], link: { href: '/docs/browsers-manage#share-a-live-view', label: 'Share a live view' },
  },
  {
    date: '2026-12-03', kind: 'New', area: 'Browsers', title: 'Cap how long a browser runs.',
    body: '`max_duration_minutes` ends a browser after a set time. A browser\'s details now include its usage and estimated cost.',
    prs: [3929], link: { href: '/docs/browsers-manage#cap-how-long-a-browser-runs', label: 'Cap how long a browser runs' },
  },
  {
    date: '2026-12-03', kind: 'Fixed', area: 'Browsers', title: 'Browsers in another region.',
    body: 'A create that names another region is made there, and the browser is listed and reachable by its id.',
    prs: [3900, 3908], link: { href: '/docs/regions', label: 'Regions' },
  },
  {
    date: '2026-12-02', kind: 'New', area: 'SDKs', title: 'Run the E2B SDK on Platinum.',
    body: 'Set a Platinum API key and the E2B domain, and the `e2b` package for TypeScript or Python creates Platinum sandboxes. Your E2B code stays the same.',
    prs: [3782, 3784], link: { href: '/docs/sdk/e2b', label: 'E2B SDK compatibility' },
  },
  {
    date: '2026-11-30', kind: 'New', area: 'Site', title: 'A pricing page.',
    body: 'The price calculator has its own page. The site and the docs share one layout.',
    prs: [3725, 3861], link: { href: '/pricing', label: 'Pricing' },
  },
  {
    date: '2026-11-30', kind: 'Improved', area: 'Networking', title: 'Egress policies on stopped sandboxes, and a list of refusals.',
    body: 'A policy set on a stopped sandbox applies before its first packet on the next start, and you can list what a policy refused. Under an allow-list, DNS cannot carry data out.',
    prs: [3878], link: { href: '/docs/egress#see-blocked-connections', label: 'See blocked connections' },
  },
  {
    date: '2026-11-29', kind: 'Improved', area: 'Dashboard', title: 'A redesigned dashboard.',
    body: 'Every dashboard page is built from one set of components. Sandbox terminals have a Clear control.',
    prs: [3245, 3736],
  },
  {
    date: '2026-11-28', kind: 'New', area: 'Sandboxes', title: 'Code contexts.',
    body: 'Pass a `context` name to `run-code` to keep a Python interpreter\'s variables and imports between calls.',
    prs: [3818], link: { href: '/docs/exec#keep-state-between-calls', label: 'Keep state between calls' },
  },
  {
    date: '2026-11-28', kind: 'New', area: 'Billing', title: 'Cap one sandbox\'s spend.',
    body: 'Set `max_cost_usd` at create. The cap covers the sandbox and every sandbox created under it, and refuses a start or new child once reached.',
    prs: [3796, 3803], link: { href: '/docs/billing#cap-one-sandbox', label: 'Cap one sandbox' },
  },
  {
    date: '2026-11-28', kind: 'New', area: 'Templates', title: 'Stateful templates from the API.',
    body: 'Mark a template stateful to capture it while it runs, memory included. Every sandbox created from it starts with its processes already running.',
    prs: [3815], link: { href: '/docs/templates#start-sandboxes-with-processes-running', label: 'Start with processes running' },
  },
  {
    date: '2026-11-27', kind: 'New', area: 'Sandboxes', title: 'Wake a stopped sandbox on a call.',
    body: 'Add `?resume=true` to an exec, run-code, file or process call. The call starts the sandbox, then runs.',
    prs: [3793], link: { href: '/docs/sandboxes-lifecycle#resume-a-sandbox-on-a-call', label: 'Resume on a call' },
  },
  {
    date: '2026-11-24', kind: 'New', area: 'TypeScript SDK', title: 'A Mastra sandbox provider.',
    body: '`@platinum-dev/mastra` runs a Mastra workspace\'s commands, processes and file tools in a Platinum sandbox.',
    prs: [3622, 3732], link: { href: '/docs/frameworks/mastra', label: 'Mastra' },
  },
  {
    date: '2026-11-23', kind: 'New', area: 'Secrets', title: 'Placeholder secrets.',
    body: 'A sandbox\'s environment can hold a placeholder such as `OPENAI_API_KEY=pt_secret_…`. An unmodified client sends it, and the egress proxy swaps in the stored value on the way out.',
    prs: [3696], link: { href: '/docs/secrets#use-placeholder-mode', label: 'Use placeholder mode' },
  },
  {
    date: '2026-11-23', kind: 'New', area: 'Runners', title: 'Platinum Runners for GitHub Actions.',
    body: 'Connect GitHub once, then set `runs-on:` to a Platinum label. Each job runs in its own fresh sandbox, which Platinum deletes when the job ends.',
    prs: [3433, 3434, 3436, 3442, 3444, 3446, 3668, 3687, 3689, 3708], link: { href: '/docs/runners', label: 'Runners' },
  },
  {
    date: '2026-11-22', kind: 'New', area: 'Volumes', title: 'Use a volume as an S3 bucket.',
    body: 'The bucket\'s name is the volume\'s name, and an object\'s key is the file\'s path. Read and write with the AWS CLI, boto3 or any other S3 client.',
    prs: [3676, 3714, 3727], link: { href: '/docs/volumes-s3', label: 'S3 API' },
  },
  {
    date: '2026-11-22', kind: 'Fixed', area: 'Browsers', title: 'A browser that stops answering restarts itself.',
    body: 'Chromium that exits is back within a few seconds; one that stops answering is restarted within about a minute. It reads unresponsive until then, and its profile is kept.',
    prs: [3569, 3667], link: { href: '/docs/browsers#when-a-browser-runs-out-of-memory', label: 'Browser statuses' },
  },
  {
    date: '2026-11-22', kind: 'Fixed', area: 'Sandboxes', title: 'Input to an exited process answers 409.',
    body: 'Writing to the stdin of a process that has exited answers 409 `process_not_running`, not 502.',
    prs: [3627], link: { href: '/docs/processes#errors', label: 'Process errors' },
  },
  {
    date: '2026-11-21', kind: 'New', area: 'Account', title: 'Referral links.',
    body: 'Share your link from the dashboard. You earn 10% of what a referred account pays for 12 months, up to $500 per account, paid out on request from $25.',
    prs: [3555], link: { href: '/docs/referrals', label: 'Referrals' },
  },
  {
    date: '2026-11-21', kind: 'Fixed', area: 'Templates', title: 'Template builds keep their cache to their organization.',
    body: 'Each organization\'s builds now use their own cache mounts, so a build cannot read another organization\'s cache.',
    prs: [3504], link: { href: '/docs/templates', label: 'Templates' },
  },
  {
    date: '2026-11-20', kind: 'New', area: 'Browsers', title: 'Saved browser profiles.',
    body: 'Save a browser\'s logins to a profile, then start new browsers from it already signed in. Profiles can be uploaded and downloaded.',
    prs: [3579], link: { href: '/docs/browsers-profiles', label: 'Saved profiles' },
  },
  {
    date: '2026-11-20', kind: 'New', area: 'MCP', title: 'Browser tools in the MCP server.',
    body: 'An agent can create a browser, open and read pages, click, type and take screenshots without CDP or Playwright code. The server never puts the CDP URL in a tool result.',
    prs: [3578], link: { href: '/docs/agents', label: 'MCP server' },
  },
  {
    date: '2026-11-20', kind: 'New', area: 'Python SDK', title: 'Agent framework integrations in platinum-sdk 0.8.0.',
    body: 'Run OpenAI Agents SDK, Deep Agents, Pydantic AI and Google ADK agents with their tools in a Platinum sandbox, not on your machine.',
    prs: [3612], link: { href: '/docs/frameworks/openai-agents', label: 'OpenAI Agents SDK' },
  },
  {
    date: '2026-11-20', kind: 'Improved', area: 'Docs', title: 'Better docs search and Markdown copies.',
    body: 'Search puts the page named for your query first. "Copy for LLM" and every page\'s `.md` twin return the whole page.',
    prs: [3499, 3501, 3557, 3620], link: { href: '/docs', label: 'Docs' },
  },
  {
    date: '2026-11-20', kind: 'Fixed', area: 'Networking', title: 'Preview URL fixes.',
    body: 'The first request after a stop answers at once, and a revoked URL stops working when the revoke returns. WebSockets reach the app with the client\'s headers and carry messages up to 128 MiB.',
    prs: [3509, 3548, 3635, 3645], link: { href: '/docs/networking#use-preview-urls', label: 'Preview URLs' },
  },
  {
    date: '2026-11-20', kind: 'Fixed', area: 'API keys', title: 'Scoped keys can read regions and runtimes.',
    body: 'A key that can create sandboxes can also read regions, runtimes and capacity, not only a `*` key.',
    prs: [3551, 3565], link: { href: '/docs/api-keys#choose-the-access-a-key-gets', label: 'Key scopes' },
  },
  {
    date: '2026-11-19', kind: 'Fixed', area: 'Webhooks', title: '`snapshot.created` and `snapshot.removed` fire.',
    body: 'Both events now arrive once per snapshot, including the snapshot a fork takes.',
    prs: [3553], link: { href: '/docs/webhooks#choose-events', label: 'Webhook events' },
  },
  {
    date: '2026-11-19', kind: 'Fixed', area: 'Templates', title: 'An image that cannot build says why.',
    body: 'An inline image that fails to build answers 422 with its build log, and a floating or untagged image answers 400. Both used to time out as a 502.',
    prs: [3496, 3552], link: { href: '/docs/templates', label: 'Templates' },
  },
  {
    date: '2026-11-19', kind: 'Fixed', area: 'Templates', title: 'A sandbox keeps its image\'s environment and working directory.',
    body: 'A sandbox from an image gets the image\'s env and `WORKDIR` and a working `/tmp`, as `docker run` would.',
    prs: [3497, 3560], link: { href: '/docs/templates#build-a-template-from-an-image', label: 'Build from an image' },
  },
  {
    date: '2026-11-19', kind: 'Fixed', area: 'Docs', title: 'Docs examples run as written.',
    body: 'Every sample in the docs was run against production, and the ones that failed are corrected. Five wrong API answers that the runs found are fixed.',
    prs: [3513, 3519, 3522, 3524, 3527, 3547, 3549], link: { href: '/docs/quickstart', label: 'Quickstart' },
  },
  {
    date: '2026-11-18', kind: 'New', area: 'Site', title: 'The Platinum blog.',
    body: 'Engineering notes on sandboxes, storage and networking, with an RSS feed.',
    prs: [3587], link: { href: '/blog', label: 'Read the blog' },
  },
  {
    date: '2026-11-18', kind: 'Fixed', area: 'CLI', title: 'The CLI retries a 429.',
    body: '`pt` now backs off and retries a rate-limited request, as the SDKs do.',
    prs: [3554], link: { href: '/docs/cli', label: 'CLI' },
  },
  {
    date: '2026-11-18', kind: 'Fixed', area: 'CLI', title: '`--no-internet` blocks outbound traffic again.',
    body: 'In `@platinum-dev/cli` 0.8.2 the flag sends a blocking policy instead of an empty one. `pt sandbox stop` reports stopped only once the sandbox is.',
    prs: [3521, 3543], link: { href: '/docs/cli#expose-ports-and-control-egress', label: 'Control egress' },
  },
  {
    date: '2026-11-18', kind: 'Fixed', area: 'Sandboxes', title: 'Background commands outlive the exec.',
    body: 'A command started with `setsid nohup cmd &` keeps running after the exec returns.',
    prs: [3518], link: { href: '/docs/exec#run-a-command', label: 'Run a command' },
  },
  {
    date: '2026-11-18', kind: 'Fixed', area: 'Templates', title: 'The template list shows every template.',
    body: 'A plain list returns every template your organization can see, not only the 50 newest.',
    prs: [3546], link: { href: '/docs/templates#list-templates', label: 'List templates' },
  },
  {
    date: '2026-11-18', kind: 'Fixed', area: 'Site', title: 'Correct prices in the comparison.',
    body: 'The comparison uses current Fly Sprites and Vercel rates, and prices RAM per GiB as the meter does.',
    prs: [3466, 3503], link: { href: '/pricing', label: 'Pricing' },
  },
  {
    date: '2026-11-17', kind: 'New', area: 'Docs', title: 'Migration guides from E2B and Modal.',
    body: 'Each guide maps every call to its Platinum equivalent, and every flow in it was run on production.',
    prs: [3379, 3494], link: { href: '/docs/migrate-from-e2b', label: 'Migrate from E2B' },
  },
  {
    date: '2026-11-17', kind: 'New', area: 'Docs', title: 'Pages that compare agent sandbox providers.',
    body: 'Compare Platinum with E2B, Daytona and other providers by isolation, pause, fork, limits and price.',
    prs: [3463, 3559, 3581, 3582], link: { href: '/docs/compare/agent-sandboxes', label: 'Providers compared' },
  },
  {
    date: '2026-11-17', kind: 'Improved', area: 'Site', title: 'Site, docs and dashboard text meet WCAG contrast.',
    body: 'Text on the site, the docs, the sign-in screen, the dashboard and the `pt login` page reads at 4.5:1 or better. Screen readers hear which tab or option is selected.',
    prs: [3363, 3384, 3457, 3464, 3465, 3473, 3475, 3510],
  },
  {
    date: '2026-11-16', kind: 'Fixed', area: 'Sandboxes', title: 'A fork keeps its source\'s timers and network policy.',
    body: 'A fork or clone now starts with the same lifecycle timers and network policy as the sandbox it came from.',
    prs: [3448], link: { href: '/docs/snapshots#fork-a-sandbox', label: 'Fork a sandbox' },
  },
  {
    date: '2026-11-16', kind: 'Fixed', area: 'Networking', title: 'Turning internet access off keeps your allow-list.',
    body: 'An update with `allow_internet_access: false` keeps the `allow_out` destinations you set.',
    prs: [3428], link: { href: '/docs/egress#block-internet-access', label: 'Block internet access' },
  },
  {
    date: '2026-11-15', kind: 'New', area: 'Browsers', title: 'Platinum Browsers.',
    body: 'Headless Chromium in its own isolated sandbox, driven with Playwright or any CDP client over a private URL. Its profile stays on disk between runs.',
    prs: [3241], link: { href: '/docs/browsers', label: 'Browsers' },
  },
  {
    date: '2026-11-15', kind: 'Improved', area: 'Sandboxes', title: 'A no-capacity error names what ran out.',
    body: 'A create refused with 503 says which resource ran out, without listing hosts.',
    prs: [3255, 3260], link: { href: '/docs/sandboxes#errors', label: 'Sandbox errors' },
  },
  {
    date: '2026-11-14', kind: 'New', area: 'Site', title: 'Brand and design system.',
    body: 'One page with the logo files, colours, type, components and the voxel set, with downloads.',
    prs: [3339], link: { href: '/design-system', label: 'Design system' },
  },
  {
    date: '2026-11-12', kind: 'Fixed', area: 'Snapshots', title: 'A snapshot deleted right after it was taken stays deleted.',
    body: 'Deleting a snapshot as soon as it finishes no longer brings it back.',
    prs: [3287], link: { href: '/docs/snapshots', label: 'Snapshots' },
  },
  {
    date: '2026-11-11', kind: 'Fixed', area: 'Self-hosting', title: 'Self-hosting fixes for the public release.',
    body: 'Template builds work on a fresh install, a reinstalled host keeps its data disk, and `PT_SECRETS_KEY` can be rotated. Upload URLs can use a public S3 endpoint.',
    prs: [3160, 3161, 3186, 3195, 3204, 3219], link: { href: '/docs/self-hosting', label: 'Self-hosting' },
  },
  {
    date: '2026-11-10', kind: 'Fixed', area: 'Webhooks', title: 'A webhook update changes only what it sends.',
    body: 'Fields you leave out of an update keep their values.',
    prs: [3207], link: { href: '/docs/webhooks#pause-change-and-delete-a-webhook', label: 'Change a webhook' },
  },
  {
    date: '2026-11-09', kind: 'New', area: 'Sandboxes', title: 'A timeline of what happened to a sandbox.',
    body: '`GET /v1/sandboxes/:id/events` lists failed starts and retries, memory that was not restored, disk pressure and resizes, newest first. Events are kept for about a week.',
    prs: [3164], link: { href: '/docs/sandboxes-events', label: 'Events' },
  },
  {
    date: '2026-11-09', kind: 'New', area: 'Self-hosting', title: 'Install Platinum with one command.',
    body: 'One command installs the control plane on Docker Compose. A single KVM machine can run the control plane and a sandbox host together.',
    prs: [3165, 3169], link: { href: '/docs/self-hosting/installation#install-with-one-command', label: 'Install with one command' },
  },
  {
    date: '2026-11-08', kind: 'Improved', area: 'Python SDK', title: 'The Python SDK retries refused requests.',
    body: 'A 429 or 503, and a 502 or 504 on a GET or DELETE, is retried up to 3 times with backoff, honoring `Retry-After`. `Platinum(retries=0)` turns it off.',
    prs: [3077], link: { href: '/docs/sdk/python', label: 'Python SDK' },
  },
  {
    date: '2026-10-30', kind: 'Improved', area: 'Status', title: 'Volumes on the status page.',
    body: 'The status page now measures create and resume with a volume, and volume create and fork.',
    prs: [2268], link: { href: '/status', label: 'Status' },
  },
  {
    date: '2026-10-29', kind: 'New', area: 'Networking', title: 'Residential exit IPs.',
    body: 'A sandbox can send its web traffic out through a residential IP instead of the datacenter address, for sites that block datacenter traffic. Billed per GiB, once your org has bought credits.',
    prs: [2254, 2258], link: { href: '/docs/residential-proxy', label: 'Residential proxy' },
  },
  {
    date: '2026-10-29', kind: 'Improved', area: 'Sandboxes', title: 'A stop says whether it saved memory.',
    body: 'Every stop answers `memory_saved`, as do the sandbox and its webhook, so you know whether the next start resumes the running processes.',
    prs: [2157], link: { href: '/docs/sandboxes-lifecycle#check-what-a-stop-kept', label: 'Check what a stop kept' },
  },
  {
    date: '2026-10-22', kind: 'New', area: 'AI Gateway', title: 'AI Gateway for every organization.',
    body: 'Open models over an OpenAI-compatible API, billed per token from the same credits as sandboxes, with zero data retention.',
    prs: [1858], link: { href: '/docs/inference', label: 'AI Gateway' },
  },
  {
    date: '2026-10-21', kind: 'New', area: 'AI Gateway', title: 'AI Gateway in the dashboard.',
    body: 'A model catalog, a quickstart, a playground, and usage by model: requests, tokens and cost over 24 hours, 7 days or 30 days.',
    prs: [1838, 1841], link: { href: '/docs/inference', label: 'AI Gateway' },
  },
];

const DAY = 86_400_000;
const utc = (day: string) => new Date(`${day}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** The Monday that starts a day's week, YYYY-MM-DD (UTC). */
export function weekOf(day: string): string {
  const d = utc(day);
  return iso(new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY));
}

export type ChangeWeek = { week: string; changes: Change[] };

const KIND_ORDER: Record<ChangeKind, number> = { New: 0, Improved: 1, Fixed: 2 };

/** The entries by week, newest week first; inside a week, new before improved before fixed, then newest first. */
export function changesByWeek(changes: readonly Change[] = CHANGES): ChangeWeek[] {
  const weeks = new Map<string, Change[]>();
  for (const c of changes) {
    const w = weekOf(c.date);
    weeks.set(w, [...(weeks.get(w) ?? []), c]);
  }
  return [...weeks.entries()]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([week, list]) => ({
      week,
      changes: list.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)),
    }));
}

/** "Nov 16 – 22, 2026" for the week that starts on a Monday; a week across months names both. */
export function weekLabel(week: string): string {
  const start = utc(week);
  const end = new Date(start.getTime() + 6 * DAY);
  const md = (d: Date, month: boolean) =>
    d.toLocaleDateString('en-US', { ...(month ? { month: 'short' } : {}), day: 'numeric', timeZone: 'UTC' });
  const sameMonth = start.getUTCMonth() === end.getUTCMonth();
  return `${md(start, true)} – ${md(end, !sameMonth)}, ${end.getUTCFullYear()}`;
}

/** The newest entry's day: the page's lastmod. */
export const changelogUpdated = (changes: readonly Change[] = CHANGES) => changes.map((c) => c.date).sort().at(-1)!;

/** The llms.txt lines: one for the page. */
export const changelogLlmsLines = (origin: string): string[] => [
  '',
  '## Changelog',
  '',
  `- [Changelog](${origin}/changelog) — what shipped on Platinum, by week, newest first (updated ${changelogUpdated()})`,
];
