# @platinum-dev/mcp changelog

## Unreleased

- App tools, in a new `apps` toolset that registers only when named (hosted: `?toolsets=apps` or `?toolsets=all`):
  `app_list`, `app_get`, `app_status`, `app_logs` (read); `app_exec` (exec); `app_env`, `app_rollback`,
  `app_lifecycle` (write); `app_deploy`, `app_delete` (manage). An env edit sends only the keys it changes, with
  `env_mode: 'merge'`. `app_deploy` with only a name, sleep, access or deploy-on-push setting saves it and deploys
  nothing. No tool shows an env value, the access secret, the push webhook's secret, credentials in a git URL (refused
  on input, taken out of stored URLs) or the API's free text: errors and failed releases are described by their code.
  Taking credentials out of URLs in logs and command output is best effort: both may contain sensitive output. Each
  channel of an answer is at most 50,000 bytes as sent. A waited release that did not go live is an error. None
  register under `--confine-sandbox`. A server built without toolsets registers every area but `apps`; the hosted
  endpoint's 401 challenge asks for `apps:read` (and `apps:write` with an exec, write or manage group) when the URL
  names the apps toolset.
- Custom domains of an app: `app_domains_list` (read), `app_domain_add`, `app_domain_verify` and `app_domain_remove`
  (manage). One that is pending, suspended or failing shows the DNS records it needs.
- `app_deploy` takes `volumes` and `release_cmd`, and `app_get` shows an app's. An answer that ended a release, and a
  release that failed, say when its release command may have run.
- `app_deploy` takes `health_cmd`, asked in place of the health path, `health_path: null`, and no port with `access_mode: 'none'`.
- `app_deploy` takes `access_mode: 'none'`, an app with no address, and what shows an app's URL says that it has none.
- `app_deploy` takes `start_cmd`, what an app starts with in place of its image's command, and `app_get` shows it. An API
  that cannot set it yet is told apart: the tool says so and changes nothing.
- `app_deploy` takes `replicas`, how many VMs run an app, and `app_get` shows it. Alone it deploys nothing.
- `app_get` shows the size that an app gets where none was set, marked `(default)`, and `size` in its data.
- `app_deploy` takes `watch_paths`, the folders and files that a push has to change to be deployed; alone it deploys nothing.
  `app_get` shows them, and the last push that was left out: its commit, how many files and when.
- `app_deploy_hook` (manage) makes, replaces or removes an app's deploy hook, a secret address that deploys it. It answers the
  key once and says that it is a secret; `app_get` says only when the hook was made.
- `app_deploy` of a new app from a git repository needs no `port`: it takes the one its Dockerfile exposes, else 3000.
- `app_deploy` takes `ports`, a port beside the main one, by name, and `app_get` shows it with its address. An API that
  cannot set it yet is told apart in the same way.
- `app_deploy` takes `autoscale`, a range in which the platform chooses `replicas` by the app's CPU load. `app_get` shows it, the
  last change and why, and what is in its way now.
- An `image` source of `app_deploy` takes `username` and `token`, the login of a registry that asks for one;
  `{ kind: "image", token: null }` removes it and deploys nothing. `app_get` says who
  the app signs in as, never the token.
- Projects of apps, which belong together and share variables: `app_projects_list` and `app_project_get` (read), `app_project_env`
  (write), `app_project_save`, `app_project_deploy` and `app_project_delete` (manage). `app_deploy` takes `project_id`, and
  `app_get` shows it. No tool shows a shared value, only its key.
- `app_deploy` takes `start_timeout_minutes` (1 to 15) and `release_timeout_minutes` (1 to 30), how long an app may take to start and
  its release command to run, and `app_get` shows both. Alone they are saved and deploy
  nothing. An API that cannot set them yet is told apart in the same way.
- `browser_create` takes `profile_id` and `persist`: the browser starts from the saved profile and, with `persist`,
  saves itself into it at every stop. Browser rows carry `profile_id` and `persist`. `browser_load_profile` (manage)
  loads a profile into a running browser, replacing what it stores. Neither starts or loads a sealed profile:
  these tools read cookies over CDP.
- A browser a create returned before its Chromium answered reads `starting` from the API, not `unresponsive`. A page
  tool on it connects and says it was still starting, not that its browser server restarted and its tabs are gone.
- Runner tools: `runner_create` (manage), `runner_run` (exec: a managed process waited to its exit, the output's tail
  returned, killed when the call is cancelled), `runner_finish` (manage; reports each cache's outcome) and
  `runner_caches_list` (read). None register under `--confine-sandbox`.
- `sandbox_create` takes `pool`, `ssh_keys` and `ttl_seconds`.
- Browser console events are off by default, so pages cannot tell a CDP client is attached. `browser_create` takes
  `console_events: true` to turn them on.
- `browser_create`'s managed proxy takes `state` (ISO 3166-2), `city`, `asn`, `network: 'mobile'` and `strict_target`;
  the result names the exit's city and says when the exit lookup placed it outside the state, city or ASN asked for.
- `browser_downloads` and `browser_download_read` (exec) list and read the files a browser's pages downloaded (text, or
  base64 for a binary file, paged); `browser_upload` (write) puts a file into a browser and, with `selector` (exec too), on
  a file input of the current tab.
- `browser_create` takes `start_url`: the browser comes back already on that page (the navigation committed), so no
  `browser_navigate` is needed first.
- `browser_captcha_detect` (exec) names each CAPTCHA on a tab: Turnstile, the Cloudflare challenge page, reCAPTCHA,
  hCaptcha and GeeTest, with its state, frame origin and box. It clicks nothing and runs no script in the page.
- `browser_captcha_solve`, in a new opt-in `solve` group, tries to pass Turnstile or the Cloudflare challenge page with
  `@platinum-dev/captcha-turnstile` over CDP input. It returns `{ ok, kind, ms, clicks }`, never the token, and refuses
  a browser created with `web_bot_auth`.
- `browser_create` takes `headful: true`: a real Chromium window on a virtual 1920x1080 display instead of headless
  Chromium. Browser rows carry `headful`.
- Browser tools. `browser_create`, `browser_list`, `browser_get`, `browser_pause`, `browser_resume` and `browser_delete`
  manage Platinum browsers. `browser_navigate`, `browser_read_page`, `browser_screenshot`, `browser_click`,
  `browser_type`, `browser_press_key`, `browser_evaluate`, `browser_wait_for` and the `browser_tab_*` tools drive one
  over CDP. No tool returns a CDP URL: the server mints a short-lived one, keeps the connection per API key and browser,
  and reconnects after a drop or when the URL expires. They need Node.js 22 or later (built-in WebSocket) or Bun.
- `sandbox_expose` takes `protocol: "tcp"` and returns `host` and `public_port`. A tcp exposure is public, so it needs `--allow-public-expose`.

## 0.3.0

First npm release of the stdio MCP server (`platinum-mcp`).

- Defaults to the hosted API; `PLATINUM_API_URL` or `PT_API_URL` point it elsewhere.
  `PT_TOKEN` is required.
- Deleting a non-empty directory without `recurse:true` says how to remove it.
- The published package bundles its dependencies on the Platinum SDK.
