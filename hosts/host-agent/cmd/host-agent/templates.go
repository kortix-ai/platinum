package main

// Template build path — turns a Docker/OCI image or a declarative spec into a
// microVM rootfs that warm-pool builders and user spawns can boot from.
//
//   buildTemplateFromImage  invokes infra/scripts/template-from-docker.sh
//                           against `image` → produces rootfs at rootfsPath,
//                           streams stdout/stderr through redactSecrets
//   buildTemplateFromSpec   runs each step (FROM/RUN/COPY/ENV/CMD) inline,
//                           composes a build context, then hands off to the
//                           same template-from-docker.sh
//   redactSecrets           regex-masks credentials that podman/docker/git
//                           commonly print so build logs (returned by
//                           GET /v1/templates) can't leak registry tokens
//
// Build output is best-effort — these scripts shell out heavily. If anything
// surfaces a real credential we'd rather drop the log line than ship it.

import (
	"context"
	"encoding/base64"
	"fmt"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// redactSecrets best-effort masks credentials that podman / docker / git
// commonly print into build logs. The logs end up in the templates table
// and are returned by GET /v1/templates — leaking a registry token there
// would expose it to anyone who can list templates. Patterns covered:
//   - HTTP basic-auth in URLs (https://user:pass@host)
//   - Authorization: Bearer <token> headers
//   - DOCKER_AUTH=...
//   - aws_secret_access_key=... / AWS_SECRET_*=...
//   - git push using https://<token>@github.com/...
//
// Always run on the build output before persisting OR logging.
var redactionPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(://[^:/\s]+):[^@\s]+@`), // url userinfo
	regexp.MustCompile(`(?i)(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._\-+/=]+`),
	regexp.MustCompile(`(?i)(authorization\s*[:=]\s*basic\s+)[A-Za-z0-9+/=]+`),
	regexp.MustCompile(`(?i)(docker_auth\s*[:=]\s*)[^\s"']+`),
	regexp.MustCompile(`(?i)(aws_secret_access_key\s*[:=]\s*)[^\s"']+`),
	regexp.MustCompile(`(?i)(api[_-]?key\s*[:=]\s*)[^\s"']+`),
	regexp.MustCompile(`(?i)(password\s*[:=]\s*)[^\s"']+`),
	// GitHub tokens. An App's installation token is ghs_<app id>_<JWT>, so dots,
	// dashes and underscores are part of it.
	regexp.MustCompile(`gh[opsu]_[A-Za-z0-9._-]{30,}`),
	regexp.MustCompile(`xox[abp]-[A-Za-z0-9-]{20,}`),                                  // Slack tokens
	regexp.MustCompile(`(` + regexp.QuoteMeta(stepScopeLabel) + `"?[=:]"?)[a-f0-9]+`), // build_step_scope.go
}

func redactSecrets(s string) string {
	for _, re := range redactionPatterns {
		// Two shapes: capture-group prefix to keep, or no group (full match) → replace whole.
		if re.NumSubexp() > 0 {
			s = re.ReplaceAllString(s, "${1}<REDACTED>")
		} else {
			s = re.ReplaceAllString(s, "<REDACTED>")
		}
	}
	return s
}

// derivePhase maps a slab of recent build output to a coarse, human phase label
// so the UI can show "Installing pip packages" instead of just a wall of logs.
// Keyword match on the LATEST chunk — order matters (later, more-specific phases
// win over earlier ones when a chunk spans a transition). Returns "" when nothing
// recognisable is in the chunk, so the CP keeps the previous phase (COALESCE).
func derivePhase(chunk string) string {
	s := strings.ToLower(chunk)
	switch {
	case strings.Contains(s, "boot-test") || strings.Contains(s, "boot test") || strings.Contains(s, "waitguestready"):
		return "Boot-testing the image"
	case strings.Contains(s, "mkfs.ext4") || strings.Contains(s, "baking") || strings.Contains(s, "template-from-docker") || strings.Contains(s, "installing rootfs"):
		return "Baking rootfs"
	case strings.Contains(s, "pip install") || strings.Contains(s, "collecting ") || strings.Contains(s, "downloading ") && strings.Contains(s, ".whl"):
		return "Installing pip packages"
	case strings.Contains(s, "pnpm") || strings.Contains(s, "npm install") || strings.Contains(s, "yarn install") || strings.Contains(s, "added ") && strings.Contains(s, "packages"):
		return "Installing node packages"
	case strings.Contains(s, "get:") || strings.Contains(s, "apt-get") || strings.Contains(s, "unpacking ") || strings.Contains(s, "setting up "):
		return "Installing apt packages"
	case strings.Contains(s, "opencode") || strings.Contains(s, "warming"):
		return "Warming OpenCode"
	case strings.Contains(s, "git clone") || strings.Contains(s, "cloning into") || strings.Contains(s, "nixpacks"):
		return "Fetching source"
	case strings.Contains(s, "pulling ") || strings.Contains(s, "copying blob") || strings.Contains(s, "copying config") || strings.Contains(s, "trying to pull"):
		return "Pulling base image"
	case strings.Contains(s, "step ") && strings.Contains(s, "/") || strings.Contains(s, "run "):
		return "Building image"
	}
	return ""
}

// buildLogSink returns a func that streams redacted build output to the CP's
// incremental /build-logs endpoint as it's produced, tagging each chunk with the
// derived phase. Rate/coalesce is handled upstream (runLowPrioBuildTemplate's
// poll ticker); this just redacts, derives phase, and POSTs. Best-effort — any
// error is swallowed so a flaky CP link can NEVER affect the build itself; the
// authoritative buildLogs still lands at /commands/complete. Returns nil (no
// streaming) when templateID is empty.
//
// A nil/empty chunk is a HEARTBEAT (buildHeartbeatInterval, buildio.go): the
// build is alive but produced no new output for a while — either genuinely
// quiet (a long apt/pip step) or SIGSTOP-paused for a co-resident guest boot.
// This function deliberately does NOT early-return on an empty chunk the way
// a real no-op skip would — it POSTs anyway, so build_last_output_at
// (schema.ts) keeps advancing. That timestamp is what the CP reconciler's
// stall-detector (reconcileStalledTemplateBuilds, reconciler.ts,
// PT_BUILD_STALL_TIMEOUT_MS) reads to tell "legitimately quiet" from
// "wedged" — see the writeup there and buildHeartbeatInterval above.
func buildLogSink(templateID string) func([]byte) {
	if templateID == "" {
		return nil
	}
	return func(chunk []byte) {
		red := ""
		if len(chunk) > 0 {
			red = redactSecrets(string(chunk))
		}
		// PROGRESS vs LIVENESS classification (Phase-5 redesign, 2026-07-23).
		// A real output chunk is always DEFENSIBLE PROGRESS. A bare heartbeat
		// (empty chunk) is progress ONLY if the build is legitimately paused for
		// a co-resident boot (frozen by design, not wedged) OR its process tree
		// actually consumed CPU/IO since the last sample (buildMadeProgress) —
		// work a wedged child cannot fake. Otherwise it is LIVENESS-only: the
		// supervisor is alive but the child made no progress, and a sustained run
		// of these is what the CP stall-detector needs to see to fire. We NEVER
		// let a chatty log goroutine alone count as progress.
		paused := buildPaused(templateID)
		progress := len(chunk) > 0 || paused || buildMadeProgress(templateID)
		body := map[string]any{"templateId": templateID, "chunk": red, "progress": progress}
		switch {
		case paused:
			// Tag explicitly so the phase readout doesn't keep showing e.g.
			// "Installing pip packages" while the build is actually frozen —
			// checked first so a heartbeat that lands mid-freeze is never
			// misreported as active progress.
			body["phase"] = "paused-for-boot"
		case len(chunk) > 0:
			if ph := derivePhase(red); ph != "" {
				body["phase"] = ph
			}
		}
		// Short timeout: a stuck POST must not pile up behind the ticker. Errors
		// are non-fatal (final logs come via /commands/complete).
		_ = postJSONTimeout(fmt.Sprintf("/internal/hosts/%s/build-logs", hostID), body, nil, 5*time.Second)
	}
}

// startPhaseHeartbeat is the OUTER-supervisor half of the lifecycle heartbeat.
// The log-streamer goroutine (runLowPrioBuildTemplate) only covers the build
// SUBPROCESS and ends the instant it exits — so a long POST-subprocess phase
// (CAS chunk upload, manifest publication) would go totally silent to the CP,
// leaving build_last_output_at / build_last_heartbeat_at stale exactly like a
// wedged build (the "goroutine ends before a legit long upload → false stall"
// the redesign closes). This keeps the phase alive: it POSTs /build-logs at
// buildHeartbeatInterval with the given phase until the returned stop() is
// called. progress=true because these phases are DEFENSIBLE active work bounded
// by their OWN timeout (the CAS upload's 30-min uctx) — a wedged upload is caught
// by that timeout, never mistaken for build progress. Returns a stop func that
// blocks until the goroutine has exited (no leak past the phase). No-op when the
// template id or CP URL is unset (dev / tests without a CP).
func startPhaseHeartbeat(templateID, phase string) func() {
	if templateID == "" || cpURL == "" {
		return func() {}
	}
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		post := func() {
			_ = postJSONTimeout(fmt.Sprintf("/internal/hosts/%s/build-logs", hostID),
				map[string]any{"templateId": templateID, "chunk": "", "progress": true, "phase": phase}, nil, 5*time.Second)
		}
		post() // stamp the phase immediately so the panel flips without waiting a full interval
		t := time.NewTicker(buildHeartbeatInterval)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				post()
			}
		}
	}()
	return func() { close(stop); <-done }
}

// maybeChunkUpload pushes the freshly-built rootfs into chunked content-
// addressed storage on S3 so other hosts can spawn from this template
// without it being pinned here. Best-effort: if S3 isn't configured, or
// if the upload fails, we return nil and the template stays host-pinned
// (legacy behaviour). Returns the manifest metadata keys to merge into
// the template.build_from_image result payload, which the control plane
// persists on the templates row.
//
// We deliberately upload AFTER the local file is written, not as a stream
// during build, so a partial S3 state never claims the template is ready.
// On any S3 failure the local rootfs is still good — the spawn path on
// THIS host falls back to legacy host-pinned behaviour.
func maybeChunkUpload(ctx context.Context, templateID, rootfsPath string) map[string]any {
	if s3Client == nil {
		log.Printf("[host-agent] chunk-upload skipped: S3 not configured (template stays host-pinned)")
		return nil
	}
	if templateID == "" {
		log.Printf("[host-agent] chunk-upload skipped: missing templateId")
		return nil
	}
	// Independent timeout from the build's. Hashing+upload of a 13 GiB
	// rootfs at 100 MiB/s is ~2 min; the 30-min ceiling guards against
	// pathologically slow links without ever serving as the normal cap.
	uctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()

	tStart := time.Now()
	// Keep the CP's stall-detector fed across the whole (potentially multi-minute
	// on a 20 GB rootfs / slow link) upload — the build subprocess is done, so its
	// log streamer is gone and nothing else would heartbeat this phase.
	stopHB := startPhaseHeartbeat(templateID, "Uploading image")
	// Idle-class the chunk read (whole 6-20 GB rootfs) + local-cache writes so a
	// build's CAS upload can't starve a co-resident guest boot's disk I/O — the
	// in-process counterpart to the build subprocess ionice (see buildio.go).
	manifest, err := cas.ChunkAndUpload(uctx, s3Client, rootfsPath, templateID, cas.UploadOptions{
		LowerIOPriority:           ioprioSetIdleSelf,
		ProducerEncodedChunkCache: regionalProducerCache(),
		Class:                     chunkclass.Template,
	})
	stopHB()
	if err != nil {
		log.Printf("[host-agent] chunk-upload failed for template=%s (%v) — template stays host-pinned", templateID, err)
		return nil
	}
	// Re-encode purely to record the manifest's content sha for the DB —
	// lets the control plane verify integrity if it ever re-fetches the
	// manifest. Cheap (~50 KB for typical chunk counts).
	_, manSha, err := manifest.Encode()
	if err != nil {
		log.Printf("[host-agent] chunk-upload manifest sha compute failed: %v", err)
		return nil
	}
	log.Printf("[host-agent] chunk-upload done template=%s chunks=%d totalSize=%d elapsed=%s",
		templateID, manifest.ChunkCount, manifest.TotalSize, time.Since(tStart))
	return map[string]any{
		"manifestS3Key": cas.ManifestKey(s3Client.KeyPrefix(), templateID),
		// Report WHICH BUCKET we wrote to. The key itself carries no bucket, so
		// without this every future reader resolves it against its own
		// PT_S3_BUCKET — fine with one bucket, wrong the moment a second region
		// exists. The CP stores it in templates.manifest_s3_bucket and ships it
		// back in the spawn payload.
		"manifestS3Bucket": s3Client.Bucket(),
		"manifestSha256":   manSha,
		"chunkSize":        manifest.ChunkSize,
		"totalSizeBytes":   manifest.TotalSize,
		"chunkCount":       manifest.ChunkCount,
	}
}

// buildTemplateFromImage runs infra/scripts/template-from-docker.sh to materialise
// a Docker/OCI image into a microVM rootfs. Streams output back as buildLogs so the
// admin panel can show progress. Best-effort path resolution — falls back to a
// well-known location if INFRA_DIR isn't exported.
// sizeFlags builds the --size-mb (+ optional --max-size-mb) args for
// template-from-docker.sh. sizeMb<=0 → "auto": the script sizes the rootfs
// from the actual built image instead of a number the caller had to guess
// (auto-sized). maxSizeMb>0 passes the per-org cap, which the script
// enforces against the size it ACTUALLY needs (so an auto-sized build still
// can't blow the cap, and the error names image-size vs cap).
func sizeFlags(sizeMb, maxSizeMb int) []string {
	sz := "auto"
	if sizeMb > 0 {
		sz = strconv.Itoa(sizeMb)
	}
	f := []string{"--size-mb", sz}
	if maxSizeMb > 0 {
		f = append(f, "--max-size-mb", strconv.Itoa(maxSizeMb))
	}
	return f
}

// buildTemplateFromImage makes a template of an image it pulls. With a store of its own
// the image is pulled into that, and no other build finds it. loginOf is the command
// whose login the pull needs, or "" (registry_login.go).
func buildTemplateFromImage(ctx context.Context, templateID, templateName, image, entrypoint, loginOf string, store *buildStore, sizeMb, maxSizeMb int, rootfsPath string) (string, error) {
	defer store.end()
	// Runtime brick-guard: heal the canonical guest-kernel modules dir before
	// the build shells out. If it can't, refuse loudly here rather than let
	// template-from-docker.sh ship (or the script's own guard hard-fail with a
	// less actionable message). See guestkmod.go.
	if err := ensureGuestModulesForBuild(); err != nil {
		return err.Error(), err
	}
	// The pulled/built image is only needed for the duration of this build (the
	// script materializes the ext4 from it). Prune it — and any other unused build
	// images — as soon as we're done so the image store can't accumulate and fill
	// the disk (the 2026-07-07 root-disk-full outage). Best-effort, non-fatal.
	// One in the build's own store goes with that.
	if store == nil {
		defer prunePodmanImages()
	}
	scriptCandidates := []string{
		os.Getenv("PT_TEMPLATE_BUILDER"),
		"/home/ubuntu/platinum/infra/scripts/template-from-docker.sh",
		"/opt/platinum/infra/scripts/template-from-docker.sh",
	}
	var script string
	for _, p := range scriptCandidates {
		if p == "" {
			continue
		}
		if _, err := os.Stat(p); err == nil {
			script = p
			break
		}
	}
	if script == "" {
		return "", fmt.Errorf("template-from-docker.sh not found (set PT_TEMPLATE_BUILDER)")
	}
	// Serialize against the host build-concurrency cap so a burst of builds can't
	// form an I/O storm that starves co-resident guest boots (see buildio.go).
	asking, asked := cancellableWait(ctx, templateID)
	defer asked()
	acquireBuildSlot(templateID)
	defer releaseBuildSlot()
	if err := store.make(maxSizeMb); err != nil {
		return err.Error(), err
	}
	if loginOf != "" {
		if err := pullWithLogin(asking, templateID, loginOf, image, store, buildLogSink(templateID)); err != nil {
			return err.Error(), err
		}
	}
	// Invoke via `bash <script>` so we don't depend on a +x bit. Also wrap with
	// sudo if we aren't root — Cloud Hypervisor + podman + chroot all need privs.
	// nice/ionice the whole build tree to the idle I/O class so its disk I/O can
	// NEVER starve a booting guest's vsock bring-up (see lowPrioBuildCommand).
	args := append([]string{"bash", script, image, templateName}, sizeFlags(sizeMb, maxSizeMb)...)
	if entrypoint != "" {
		args = append(args, "--entrypoint", entrypoint)
	}
	if store != nil {
		args = append(args, builderRootlessArgs(store)...)
	}
	if loginOf != "" {
		args = append(args, "--skip-pull")
	}
	args = maybeSudo(append(args, builderUsernsArgs()...))
	log.Printf("[host-agent] template-build: %s template=%s image=%q", script, templateName, image)
	cmd := lowPrioBuildCommand(args...)
	// INVM_AGENT path is normally root-only (/var/platinum/data/builds/...); the
	// build env (buildenv.go) forwards it so the script picks up a custom location.
	// Stream output live + register the pgroup under templateID so it can be cancelled.
	out, err := runLowPrioBuildTemplate(templateID, buildLogSink(templateID), cmd)
	logs := redactSecrets(string(out))
	// Trim to last ~32 KiB so the row insertion in Postgres doesn't fight a giant JSON payload.
	if len(logs) > 32*1024 {
		logs = "…(truncated)…\n" + logs[len(logs)-32*1024:]
	}
	if err != nil {
		return logs, fmt.Errorf("template build failed: %w", err)
	}
	// Verify the rootfs got written to the expected place.
	if _, statErr := os.Stat(rootfsPath); statErr != nil {
		return logs, fmt.Errorf("build claimed success but rootfs missing at %s: %w", rootfsPath, statErr)
	}
	log.Printf("[host-agent] template-build done: %s", templateName)
	return logs, nil
}

// buildTemplateFromSpec writes a Dockerfile from a declarative step list, runs
// `podman build`, then hands the resulting local image to template-from-docker.sh
// (with --skip-pull so it uses our just-built tag instead of trying to pull).
//
// Step ops: env / workdir / user / run / pip / npm / apt / copy /
// kernel_modules. kernel_modules is a host-side rootfs capability.
// Anything unknown is silently skipped — callers should send valid ops.
func kernelModuleProfileFromSteps(steps []map[string]any) (string, error) {
	profile := "runtime"
	for i, step := range steps {
		if str(step["op"]) != "kernel_modules" {
			continue
		}
		requested := str(step["profile"])
		if requested != "container" {
			return "", fmt.Errorf("step %d kernel_modules: unsupported profile %q", i, requested)
		}
		profile = requested
	}
	return profile, nil
}

func buildTemplateFromSpec(templateID, cacheScope, name, baseImage string, steps []map[string]any, entrypoint string, sizeMb, maxSizeMb int, rootfsPath string) (string, error) {
	if err := ensureGuestModulesForBuild(); err != nil {
		return err.Error(), err
	}
	// Prune the just-built aec-build/* image (+ any other unused images) once the
	// build finishes — the store must not accumulate (2026-07-07 root-disk-full).
	// Deferred BEFORE the slot acquire (LIFO) so the prune runs after our own
	// slot is released — the prune skips itself while any slot is held.
	defer prunePodmanImages()
	// Bound concurrent builds so a storm can't saturate the disk (buildio.go).
	acquireBuildSlot(templateID)
	defer releaseBuildSlot()
	work, err := buildWorkDir("aec-build-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(work)
	kernelModuleProfile, err := kernelModuleProfileFromSteps(steps)
	if err != nil {
		return "", err
	}

	dockerfile, err := specToDockerfile(baseImage, steps, entrypoint, work)
	if err != nil {
		return dockerfile, err
	}
	return finishSpecBuild(templateID, cacheScope, name, dockerfile, work, entrypoint, kernelModuleProfile, sizeMb, maxSizeMb, rootfsPath)
}

// specToDockerfile renders a build spec into a Containerfile, writing any
// inline `copy` payloads into ctxDir.
//
// Split out from buildTemplateFromSpec so the rendering can be tested without
// podman, a build slot, or a disk image. The bug it exists to prevent
// (2026-08-08, multi-line RUN → podman exit 125) was invisible to every test
// because the only way to reach this code was to run a real build.
func specToDockerfile(baseImage string, steps []map[string]any, entrypoint, ctxDir string) (string, error) {
	work := ctxDir
	var df strings.Builder
	if err := specLineField(-1, "base image", baseImage); err != nil {
		return "", err
	}
	df.WriteString("FROM " + baseImage + "\n")
	for i, st := range steps {
		op, _ := st["op"].(string)
		// Each value below is written into a Containerfile line as it is. A line
		// break in one would add instructions the step list never had (the API
		// refuses them first: templateSpecSteps.ts).
		var field, value string
		switch op {
		case "env":
			field, value = "env key", str(st["key"])
		case "workdir":
			field, value = "workdir path", str(st["path"])
		case "user":
			field, value = "user", str(st["user"])
		case "copy":
			field, value = "copy dst", str(st["dst"])
			if err := specLineField(i, "copy mode", str(st["mode"])); err != nil {
				return df.String(), err
			}
		case "pip", "npm", "apt":
			field, value = op+" package", strings.Join(asStringSlice(st["packages"]), " ")
		}
		if err := specLineField(i, field, value); err != nil {
			return df.String(), err
		}
		switch op {
		case "env":
			df.WriteString(fmt.Sprintf("ENV %s=%q\n", str(st["key"]), str(st["value"])))
		case "workdir":
			df.WriteString("WORKDIR " + str(st["path"]) + "\n")
		case "user":
			df.WriteString("USER " + str(st["user"]) + "\n")
		case "run":
			// A multi-line cmd is ONE shell script, not N Dockerfile lines.
			//
			// Written verbatim, podman reads lines 2..N as INSTRUCTIONS. A step
			// as ordinary as
			//     set -eux
			//     export DEBIAN_FRONTEND=noninteractive
			//     apt-get update
			// failed Kortix's CI template on 2026-08-08 with
			//     Error: building at STEP "EXPORT ": Unknown instruction: "EXPORT"
			// i.e. podman exit 125 — a deterministic parse failure, not retried,
			// and paged as OUR fault because 125 means podman could not create
			// the container at all. Single-line cmds are unaffected.
			//
			// Emitted as a heredoc so the SAME expander that gives context
			// builds their multi-line RUN semantics (heredoc.go — body becomes a
			// COPY'd script, shebang honoured) applies here too. buildah 1.33
			// cannot parse heredocs itself; expandHeredocs below runs before
			// podman ever sees the file.
			if cmd := str(st["cmd"]); strings.Contains(cmd, "\n") {
				tag := fmt.Sprintf("PT_SPEC_RUN_%d", i)
				// The terminator must not occur in the body it terminates.
				for strings.Contains(cmd, tag) {
					tag += "_X"
				}
				df.WriteString("RUN <<'" + tag + "'\n" + cmd + "\n" + tag + "\n")
			} else {
				// Written after "RUN ", a leading "--" is a RUN flag
				// (--mount=..., --network=...), which a step has no business
				// passing. The heredoc form above is a script body; no flags.
				if strings.HasPrefix(strings.TrimLeftFunc(cmd, unicode.IsSpace), "--") {
					return df.String(), fmt.Errorf("%s: step %d run: a single-line cmd starting with \"--\" "+
						"would be read as RUN flags; start it with the command", containerfileRefusedPrefix, i)
				}
				df.WriteString("RUN " + cmd + "\n")
			}
		case "pip":
			pkgs := asStringSlice(st["packages"])
			if len(pkgs) > 0 {
				df.WriteString("RUN pip install --no-cache-dir " + shellArgs(pkgs) + "\n")
			}
		case "npm":
			pkgs := asStringSlice(st["packages"])
			if len(pkgs) > 0 {
				df.WriteString("RUN npm install -g " + shellArgs(pkgs) + "\n")
			}
		case "apt":
			pkgs := asStringSlice(st["packages"])
			if len(pkgs) > 0 {
				df.WriteString("RUN apt-get update && apt-get install -y --no-install-recommends " +
					shellArgs(pkgs) + " && rm -rf /var/lib/apt/lists/*\n")
			}
		case "copy":
			b64, _ := st["content_b64"].(string)
			dst := str(st["dst"])
			if b64 == "" || dst == "" {
				continue
			}
			raw, err := base64.StdEncoding.DecodeString(b64)
			if err != nil {
				return df.String(), fmt.Errorf("step %d copy: bad base64: %w", i, err)
			}
			fname := fmt.Sprintf("inline-%d", i)
			if err := os.WriteFile(filepath.Join(work, fname), raw, 0644); err != nil {
				return df.String(), err
			}
			df.WriteString(fmt.Sprintf("COPY %s %s\n", fname, dst))
			if mode, ok := st["mode"].(string); ok && mode != "" {
				df.WriteString(fmt.Sprintf("RUN chmod %s %s\n", mode, dst))
			}
		case "kernel_modules":
			// Host-side rootfs capability. It does not produce a Dockerfile line.
		}
	}
	if entrypoint != "" {
		df.WriteString("CMD [\"sh\", \"-c\", " + jsonStr(entrypoint) + "]\n")
	}

	dockerfile := df.String()
	if err := os.WriteFile(filepath.Join(work, "Dockerfile"), []byte(dockerfile), 0644); err != nil {
		return dockerfile, err
	}
	// Materialise any heredoc the loop above emitted (multi-line RUN). buildah
	// 1.33.7 — the newest podman on noble — takes `<<TAG` literally and fails
	// the build, so the file must contain no heredocs by the time podman runs.
	// A no-op for specs whose run steps are all single-line.
	if _, err := expandHeredocs(filepath.Join(work, "Dockerfile"), work); err != nil {
		return dockerfile, fmt.Errorf("expand multi-line run steps: %w", err)
	}
	// Report what podman actually built, not what we generated before expansion
	// — the build log is the only artefact an operator gets after a failure.
	if expanded, err := os.ReadFile(filepath.Join(work, "Dockerfile")); err == nil {
		dockerfile = string(expanded)
	}
	return dockerfile, nil
}

// specLineField refuses a spec value that specToDockerfile would write into a
// Containerfile line with a line break in it. step < 0 is the spec itself. The
// prefix is the Containerfile guard's (containerfile_guard.go): the input is
// the tenant's, and it fails the same way on every host.
func specLineField(step int, field, value string) error {
	if !strings.ContainsAny(value, "\r\n") {
		return nil
	}
	where := field
	if step >= 0 {
		where = fmt.Sprintf("step %d %s", step, field)
	}
	return fmt.Errorf("%s: %s: a line break would add lines to the Containerfile", containerfileRefusedPrefix, where)
}

// finishSpecBuild runs podman against the rendered context and hands the image
// to template-from-docker.sh.
func finishSpecBuild(templateID, cacheScope, name, dockerfile, work, entrypoint, kernelModuleProfile string, sizeMb, maxSizeMb int, rootfsPath string) (string, error) {
	localTag := localBuildTag(name)
	log.Printf("[host-agent] spec-build: podman build -t %s (workdir %s)", localTag, work)
	// --network=host: a build only needs outbound internet (apt/pip/npm), never an
	// isolated netns. Routing RUN steps through the host net skips netavark's
	// per-build bridge setup, which under netavark 1.4.0 intermittently races on
	// its iptables/nft chains ("Chain already exists") and fails the whole build —
	// a transient host glitch that then sticks as a cached build_failed template.
	// Idle-class I/O (see lowPrioBuildCommand): podman's layer extraction + overlay
	// writes must not starve a co-resident guest boot's disk I/O.
	ensurePodmanShortNames() // short-name FROM must resolve; see registries.go
	// Rootful, or pt-builder's rootless podman (build_rootless.go).
	// The Containerfile guard runs here, on the file specToDockerfile wrote.
	bprefix, bdone, perr := podmanBuildArgv(templateID, cacheScope, work, filepath.Join(work, "Dockerfile"), nil)
	if perr != nil {
		return dockerfile, perr
	}
	args := maybeSudo(append(bprefix, "-t", localTag, work))
	sink := buildLogSink(templateID)
	bcmd := lowPrioBuildCommand(args...)
	bout, berr := runLowPrioBuildTemplate(templateID, sink, bcmd)
	bdone()
	logs := redactSecrets(dockerfile + "\n\n---- podman build ----\n" + string(bout))
	if berr != nil {
		if len(logs) > 32*1024 {
			logs = logs[len(logs)-32*1024:]
		}
		if d := buildFailureDetail(logs); d != "" {
			return logs, fmt.Errorf("podman build: %w — %s", berr, d)
		}
		return logs, fmt.Errorf("podman build: %w", berr)
	}

	// Hand off to template-from-docker.sh. Re-uses every code path: extract,
	// inject invm-agent, mkfs.ext4, install at rootfsPath.
	scriptCandidates := []string{
		os.Getenv("PT_TEMPLATE_BUILDER"),
		"/home/ubuntu/platinum/infra/scripts/template-from-docker.sh",
		"/opt/platinum/infra/scripts/template-from-docker.sh",
	}
	var script string
	for _, p := range scriptCandidates {
		if p == "" {
			continue
		}
		if _, err := os.Stat(p); err == nil {
			script = p
			break
		}
	}
	if script == "" {
		return logs, fmt.Errorf("template-from-docker.sh not found (set PT_TEMPLATE_BUILDER)")
	}
	sargs := append([]string{"bash", script, localTag, name}, append(sizeFlags(sizeMb, maxSizeMb), "--skip-pull")...)
	sargs = append(sargs, "--kernel-modules", kernelModuleProfile)
	if entrypoint != "" {
		sargs = append(sargs, "--entrypoint", entrypoint)
	}
	sargs = maybeSudo(append(append(sargs, builderUsernsArgs()...), builderRootlessArgs(nil)...))
	scmd := lowPrioBuildCommand(sargs...) // idle I/O class → never starves a guest boot
	sout, serr := runLowPrioBuildTemplate(templateID, sink, scmd)
	logs += "\n---- template-from-docker.sh ----\n" + redactSecrets(string(sout))
	if len(logs) > 32*1024 {
		logs = "…(truncated)…\n" + logs[len(logs)-32*1024:]
	}
	if serr != nil {
		return logs, rootfsBuildFailure(serr, string(sout))
	}

	if _, statErr := os.Stat(rootfsPath); statErr != nil {
		return logs, fmt.Errorf("rootfs missing at %s: %w", rootfsPath, statErr)
	}
	return logs, nil
}

// buildTemplateFromContext downloads an UPLOADED build context (.tar.gz) from S3,
// extracts it, runs `podman build -f <dockerfile> <ctx>`, then hands the local
// image to template-from-docker.sh (--skip-pull) — same bake path as from-spec.
// This is the build-from-Dockerfile path: the caller (e.g. Kortix) ships a
// Dockerfile + files (incl. large baked binaries) we can't express as inline
// steps. Build output is redacted + tail-trimmed like the other build fns.
func buildTemplateFromContext(ctx context.Context, templateID, cacheScope, name, contextS3Key, dockerfile, entrypoint string, railpack *railpackBuild, store *buildStore, env buildEnv, sizeMb, maxSizeMb int, rootfsPath string) (string, error) {
	// Prune the just-built aec-build/* image (+ any other unused images) once the
	// build finishes — the store must not accumulate (2026-07-07 root-disk-full).
	// This is the kortix-default base build path. Deferred BEFORE the slot
	// acquire (LIFO) so the prune runs after our own slot is released — the
	// prune skips itself while any slot is held.
	if store == nil {
		defer prunePodmanImages()
	}
	// Bound concurrent builds so a storm can't saturate the disk (buildio.go).
	acquireBuildSlot(templateID)
	defer releaseBuildSlot()
	defer store.end()
	if err := store.make(maxSizeMb); err != nil {
		return err.Error(), err
	}
	if s3Client == nil {
		return "", fmt.Errorf("S3 not configured on this host")
	}
	if err := ensureGuestModulesForBuild(); err != nil {
		return err.Error(), err
	}
	work, err := store.workDir("aec-ctx-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(work)

	// 1. Download the context tar from S3.
	tarPath := filepath.Join(work, "context.tar.gz")
	dctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	if _, err := s3Client.Download(dctx, contextS3Key, tarPath); err != nil {
		return "", fmt.Errorf("download build context %s: %w", contextS3Key, err)
	}

	// 2. Extract into a clean dir.
	ctxDir := filepath.Join(work, "ctx")
	if err := os.MkdirAll(ctxDir, 0755); err != nil {
		return "", err
	}
	sink := buildLogSink(templateID)
	// Idle-class I/O: extracting a large build context (baked binaries) is heavy
	// disk write that must not starve a co-resident guest boot (lowPrioBuildCommand).
	// The gunzip runs here, capped at the org's template size (decompresscap.go),
	// and feeds tar's stdin: one pass, as `tar -xzf` was, but never past the cap.
	if out, err := extractContextCapped(tarPath, ctxDir, contextInflateLimit(maxSizeMb), func(cmd *exec.Cmd) ([]byte, error) {
		return runLowPrioBuildTemplate(templateID, sink, cmd)
	}); err != nil {
		return string(out), fmt.Errorf("extract build context: %w: %s", err, out)
	}

	df := dockerfile
	if df == "" {
		df = "Dockerfile"
	}
	// LM1: the Dockerfile must be a file INSIDE the extracted context — not a
	// `..` escape, not a symlink the tarball carries to a host path (buildpath.go).
	dfPath, err := resolveBuildPath(ctxDir, df, "dockerfile")
	if err != nil {
		return err.Error(), err
	}
	if err := missingDockerfile(dfPath, df, "the uploaded context"); err != nil {
		if railpack != nil { // an app's folder (build_railpack.go)
			return bakeWithRailpack(railpack, store, templateID, name, work, ctxDir, "", env, nil, sizeMb, maxSizeMb, rootfsPath, "", sink)
		}
		return err.Error(), err
	}
	if err := requireDockerfileFile(dfPath); err != nil {
		return err.Error(), err
	}

	// buildah 1.33 (podman 4.9.3, newest on noble) cannot parse Dockerfile
	// heredocs; expand them into real context files first. No-op when the
	// Dockerfile has none. See heredoc.go.
	if n, e := expandHeredocs(dfPath, ctxDir); e != nil {
		return "", fmt.Errorf("dockerfile heredoc: %w", e)
	} else if n {
		log.Printf("[host-agent] context-build: expanded Dockerfile heredocs for %s", templateID)
		sink([]byte("\x1b[36m\u25b6\x1b[0m Expanded Dockerfile heredocs (podman 4.9 lacks native support)\n"))
	}

	// 3. podman build.
	localTag := localBuildTag(name)
	log.Printf("[host-agent] context-build: podman build -t %s -f %s (ctx %s)", localTag, df, ctxDir)
	// host net — see spec-build (avoids netavark chain race). idle I/O class via
	// lowPrioBuildCommand → the build's disk I/O never starves a guest boot.
	ensurePodmanShortNames() // short-name FROM must resolve; see registries.go
	// Rootful, or pt-builder's rootless podman (build_rootless.go).
	secrets, err := env.apply(dfPath, work, sink)
	if err != nil {
		return err.Error(), err
	}
	// The Containerfile guard runs here, on dfPath after heredoc expansion and build variables.
	bprefix, bdone, perr := podmanBuildArgv(templateID, cacheScope, work, dfPath, store)
	if perr != nil {
		return perr.Error(), perr
	}
	bargs := maybeSudo(append(append(bprefix, secrets...), "-t", localTag, ctxDir))
	bcmd := lowPrioBuildCommand(bargs...)
	bout, berr := runLowPrioBuildTemplate(templateID, sink, bcmd)
	bdone()
	logs := redactSecrets("---- podman build ----\n" + string(bout))
	if berr != nil {
		if len(logs) > 32*1024 {
			logs = logs[len(logs)-32*1024:]
		}
		if d := buildFailureDetail(logs); d != "" {
			return logs, fmt.Errorf("podman build: %w — %s", berr, d)
		}
		return logs, fmt.Errorf("podman build: %w", berr)
	}

	// 4. Hand the built image to template-from-docker.sh (--skip-pull) — same
	//    extract + inject invm-agent + mkfs.ext4 path as from-image/from-spec.
	scriptCandidates := []string{
		os.Getenv("PT_TEMPLATE_BUILDER"),
		"/home/ubuntu/platinum/infra/scripts/template-from-docker.sh",
		"/opt/platinum/infra/scripts/template-from-docker.sh",
	}
	var script string
	for _, pth := range scriptCandidates {
		if pth == "" {
			continue
		}
		if _, err := os.Stat(pth); err == nil {
			script = pth
			break
		}
	}
	if script == "" {
		return logs, fmt.Errorf("template-from-docker.sh not found (set PT_TEMPLATE_BUILDER)")
	}
	sargs := append([]string{"bash", script, localTag, name}, append(sizeFlags(sizeMb, maxSizeMb), "--skip-pull")...)
	if entrypoint != "" {
		sargs = append(sargs, "--entrypoint", entrypoint)
	}
	sargs = maybeSudo(append(append(sargs, builderUsernsArgs()...), builderRootlessArgs(store)...))
	scmd := lowPrioBuildCommand(sargs...) // idle I/O class → never starves a guest boot
	sout, serr := runLowPrioBuildTemplate(templateID, sink, scmd)
	logs += "\n---- template-from-docker.sh ----\n" + redactSecrets(string(sout))
	if len(logs) > 32*1024 {
		logs = "…(truncated)…\n" + logs[len(logs)-32*1024:]
	}
	if serr != nil {
		return logs, rootfsBuildFailure(serr, string(sout))
	}
	if _, statErr := os.Stat(rootfsPath); statErr != nil {
		return logs, fmt.Errorf("rootfs missing at %s: %w", rootfsPath, statErr)
	}
	return logs, nil
}

// gitTokenConfigEnv is the environment that makes git send `token` as
// x-access-token basic auth to repo's origin only (http.<origin>/.extraHeader),
// without the token ever being in argv or a config file. ok is false when repo
// is not an http(s) URL (the token is then not sent anywhere).
func gitTokenConfigEnv(repo, token string) ([]string, bool) {
	u, err := url.Parse(repo)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return nil, false
	}
	origin := u.Scheme + "://" + u.Host + "/"
	cred := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + token))
	return []string{
		"GIT_CONFIG_COUNT=1",
		"GIT_CONFIG_KEY_0=http." + origin + ".extraHeader",
		"GIT_CONFIG_VALUE_0=Authorization: Basic " + cred,
	}, true
}

var gitCommit = regexp.MustCompile(`^[0-9a-f]{40}$`)

// gitSourceCommands puts the source of a git build in dir, shallow. With a
// commit it is exactly that commit, whatever the branch holds by now; without
// one, the tip of ref, or of the default branch when ref is empty.
func gitSourceCommands(repo, ref, commit, dir string) [][]string {
	if !gitCommit.MatchString(commit) {
		clone := []string{"git", "clone", "--depth", "1", "--single-branch"}
		if ref != "" {
			clone = append(clone, "--branch", ref)
		}
		return [][]string{append(clone, "--", repo, dir)}
	}
	return [][]string{
		{"git", "init", "--quiet", "--", dir},
		{"git", "-C", dir, "remote", "add", "--", "origin", repo},
		{"git", "-C", dir, "fetch", "--depth", "1", "origin", commit},
		{"git", "-C", dir, "checkout", "--quiet", "--detach", commit},
	}
}

// missingDockerfile refuses a Dockerfile that is not where the caller said. The
// prefix files it as the tenant's input (containerfileRefusedPrefix): it fails
// the same on every host, so it is neither retried nor paged.
func missingDockerfile(dfPath, name, where string) error {
	if _, err := os.Stat(dfPath); !os.IsNotExist(err) {
		return nil
	}
	return fmt.Errorf("%s: there is no %s in %s", containerfileRefusedPrefix, strconv.Quote(name), where)
}

// buildTemplateFromGit clones a PUBLIC git repo and builds it into a template.
// It mirrors buildTemplateFromContext, but the build context is a shallow clone
// instead of an S3 tarball, and when the repo has no Dockerfile it falls back to
// nixpacks (framework auto-detect → generated Dockerfile), or for an app to
// Railpack (build_railpack.go). Everything from the podman build onward is identical to from-context. No S3 needed to BUILD (the
// CAS chunk-upload afterwards still needs S3, same as every other build path).
func buildTemplateFromGit(ctx context.Context, templateID, cacheScope, name, repo, ref, commit, subdir, dockerfile string, repoTok repoToken, site *siteFolder, railpack *railpackBuild, store *buildStore, env buildEnv, sizeMb, maxSizeMb int, rootfsPath string) (string, error) {
	if railpack != nil && (dockerfile == railpackFence || dockerfile == railpackTrialFence) {
		dockerfile = ""
	}
	// Prune after our own slot release (LIFO) — see buildTemplateFromContext.
	if store == nil {
		defer prunePodmanImages()
	}
	asking, asked := cancellableWait(ctx, templateID)
	defer asked()
	acquireBuildSlot(templateID)
	defer releaseBuildSlot()
	defer store.end()
	if err := store.make(maxSizeMb); err != nil {
		return err.Error(), err
	}
	if err := ensureGuestModulesForBuild(); err != nil {
		return err.Error(), err
	}
	token, err := repoTok.get(asking, templateID)
	if err != nil {
		return err.Error(), err
	}
	work, err := store.workDir("aec-git-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(work)

	// PRIVATE repos: the token rides an http.extraHeader scoped to the repo's
	// origin, passed in the environment (GIT_CONFIG_COUNT/KEY/VALUE, git >= 2.31).
	// Never argv (/proc/<pid>/cmdline is world-readable on the host, including to
	// an escaped build and every per-VM CH uid) and never .git/config (it would
	// land in the build context and the image). The clone URL stays `repo`, so
	// nothing to scrub afterwards. redact() still scrubs the raw token from output.
	redact := func(s string) string {
		s = redactSecrets(s)
		if token != "" {
			s = strings.ReplaceAll(s, token, "***")
		}
		return s
	}
	cloneEnv := []string{"GIT_TERMINAL_PROMPT=0"}
	if token != "" {
		if hdr, ok := gitTokenConfigEnv(repo, token); ok {
			cloneEnv = append(cloneEnv, hdr...)
		}
	}

	repoDir := filepath.Join(work, "repo")
	sink := buildLogSink(templateID)
	logs := redact("---- git clone (" + repo + ") ----\n") // a token can be in the URL itself
	var keep func(tag, logs string) (string, error)        // instead of making a template
	if site != nil {
		keep = func(tag, logs string) (string, error) {
			said, err := site.keep(asking, templateID, tag, work, store, siteSecrets(env, token), sink)
			if logs += said; len(logs) > 32*1024 {
				logs = "…(truncated)…\n" + logs[len(logs)-32*1024:]
			}
			return logs, err
		}
	}
	for _, args := range gitSourceCommands(repo, ref, commit, repoDir) {
		ccmd := lowPrioBuildCommand(args...)
		ccmd.Env = append(ccmd.Env, cloneEnv...)
		cout, cerr := runLowPrioBuildTemplate(templateID, sink, ccmd)
		logs += redact(string(cout))
		if cerr != nil {
			return logs, fmt.Errorf("git clone failed (private repo without/with a bad token, or ref missing): %w", cerr)
		}
	}

	// Build context = repo root, or a subdir for monorepos. Guard against an
	// escape, lexical (../) or through a symlink the repo itself ships
	// (buildpath.go): the lexical check alone let a committed symlink through.
	appDir := repoDir
	if subdir != "" {
		var rerr error
		if appDir, rerr = resolveBuildPath(repoDir, subdir, "subdir"); rerr != nil {
			return logs, fmt.Errorf("subdir escapes repo: %w", rerr)
		}
		if st, serr := os.Stat(appDir); serr != nil || !st.IsDir() {
			return logs, fmt.Errorf("subdir not found in repo: %s", subdir)
		}
	}

	// 2. Choose a Dockerfile: the given path or repo Dockerfile if present, else
	//    nixpacks framework auto-detect writes one to <appDir>/.nixpacks/Dockerfile.
	df := dockerfile
	if df == "" {
		df = "Dockerfile"
	}
	// LM1: relative to the subdir as before (so `../../Dockerfile` from a
	// monorepo package still reaches the repo root), but it must land inside
	// the clone, and not through a symlink to a host path.
	dfPath, derr := resolveBuildPath(repoDir, filepath.Join(subdir, df), "dockerfile")
	if derr != nil {
		return logs, derr
	}
	// A repo-provided Dockerfile in a monorepo SUBDIR almost always references
	// paths from the REPO ROOT (e.g. `COPY apps/web/.next/standalone ./`, `COPY
	// LICENSE /`), the way `docker build -f apps/web/Dockerfile .` works. So a
	// repo Dockerfile builds with the repo ROOT as context; only nixpacks (which
	// scopes to the app dir + emits .nixpacks/ there) builds from the subdir.
	buildCtx := repoDir
	// Asked for by name and not there: say so. Detecting a framework instead
	// built something else than what was asked, or failed about nixpacks.
	if dockerfile != "" {
		if err := missingDockerfile(dfPath, filepath.Join(subdir, dockerfile), "the repository"); err != nil {
			return logs, err
		}
	}
	if _, serr := os.Stat(dfPath); serr != nil {
		// An app's: Railpack builds it or nothing does (build_railpack.go).
		if railpack != nil {
			return bakeWithRailpack(railpack, store, templateID, name, work, repoDir, subdir, env, keep, sizeMb, maxSizeMb, rootfsPath, logs, sink)
		}
		nixpacks, nerr := exec.LookPath("nixpacks")
		if nerr != nil {
			return logs, fmt.Errorf("no %s found in the repo and nixpacks is not installed on this host", df)
		}
		// --out writes .nixpacks/Dockerfile + assets without building (podman does
		// the actual build below, so no docker/podman conflict). nixpacks runs as
		// root and writes into the tenant's clone: a committed `.nixpacks` symlink
		// (to /etc/cron.d, /root/.ssh, …) would send those writes onto the host.
		// Remove whatever the repo ships under that name first (RemoveAll on a
		// symlink removes the link, never its target), and resolve the output
		// path afterwards so nothing outside the clone is ever read or rewritten.
		if err := os.RemoveAll(filepath.Join(appDir, ".nixpacks")); err != nil {
			return logs, fmt.Errorf("nixpacks: clear .nixpacks: %w", err)
		}
		nout, nxerr := runLowPrioBuildTemplate(templateID, sink, lowPrioBuildCommand(nixpacks, "build", appDir, "--out", appDir))
		logs += "\n---- nixpacks (framework detect) ----\n" + redactSecrets(string(nout))
		if nxerr != nil {
			return logs, fmt.Errorf("nixpacks generate: %w", nxerr)
		}
		// appDir is resolved (resolveBuildPath) when a subdir was given; compare
		// against the resolved clone root so the relative path stays inside it.
		realRepo, rerr := filepath.EvalSymlinks(repoDir)
		if rerr != nil {
			return logs, fmt.Errorf("nixpacks output: %w", rerr)
		}
		realApp, rerr := filepath.EvalSymlinks(appDir)
		if rerr != nil {
			return logs, fmt.Errorf("nixpacks output: %w", rerr)
		}
		rel, rerr := filepath.Rel(realRepo, filepath.Join(realApp, ".nixpacks", "Dockerfile"))
		if rerr != nil {
			return logs, fmt.Errorf("nixpacks output: %w", rerr)
		}
		if dfPath, rerr = resolveBuildPath(repoDir, rel, "nixpacks dockerfile"); rerr != nil {
			return logs, rerr
		}
		buildCtx = appDir
		if st, e := os.Lstat(dfPath); e != nil || !st.Mode().IsRegular() {
			return logs, fmt.Errorf("nixpacks produced no Dockerfile")
		}
	}

	if err := requireDockerfileFile(dfPath); err != nil {
		return logs, err
	}
	// Same heredoc expansion as the context build — a cloned repo's Dockerfile
	// is just as likely to use them. See heredoc.go.
	if n, e := expandHeredocs(dfPath, buildCtx); e != nil {
		return logs, fmt.Errorf("dockerfile heredoc: %w", e)
	} else if n {
		log.Printf("[host-agent] git-build: expanded Dockerfile heredocs for %s", templateID)
		sink([]byte("\x1b[36m\u25b6\x1b[0m Expanded Dockerfile heredocs (podman 4.9 lacks native support)\n"))
	}

	// 3. podman build — context per the note above (repo root for a Dockerfile).
	localTag := localBuildTag(name)
	log.Printf("[host-agent] git-build: podman build -t %s -f %s (ctx %s)", localTag, dfPath, buildCtx)
	ensurePodmanShortNames() // short-name FROM must resolve; see registries.go
	// Rootful, or pt-builder's rootless podman (build_rootless.go).
	secrets, err := env.apply(dfPath, work, sink)
	if err != nil {
		return logs, err
	}
	// The Containerfile guard runs here, on dfPath after heredoc expansion and build variables.
	bprefix, bdone, perr := podmanBuildArgv(templateID, cacheScope, work, dfPath, store)
	if perr != nil {
		return logs, perr
	}
	bargs := maybeSudo(append(append(bprefix, secrets...), "-t", localTag, buildCtx))
	bout, berr := runLowPrioBuildTemplate(templateID, sink, lowPrioBuildCommand(bargs...))
	bdone()
	logs += "\n---- podman build ----\n" + redactSecrets(string(bout))
	if berr != nil {
		if len(logs) > 32*1024 {
			logs = logs[len(logs)-32*1024:]
		}
		if d := buildFailureDetail(logs); d != "" {
			return logs, fmt.Errorf("podman build: %w — %s", berr, d)
		}
		return logs, fmt.Errorf("podman build: %w", berr)
	}

	if keep != nil {
		return keep(localTag, logs)
	}
	return bakeGitImage(store, templateID, localTag, name, sizeMb, maxSizeMb, rootfsPath, logs, sink)
}

// bakeWithRailpack is the rest of the build of an app at dir/subdir that has no
// Dockerfile. logs is the build's log so far. keep is what a build does with its image
// that makes no template of it, else nil.
func bakeWithRailpack(railpack *railpackBuild, store *buildStore, templateID, name, work, dir, subdir string, env buildEnv, keep func(tag, logs string) (string, error), sizeMb, maxSizeMb int, rootfsPath, logs string, sink func([]byte)) (string, error) {
	tag := localBuildTag(name)
	rlogs, err := buildWithRailpack(railpack, templateID, work, dir, subdir, tag, env, store, keep != nil, sink)
	logs += rlogs
	if err != nil {
		if len(logs) > 32*1024 {
			logs = logs[len(logs)-32*1024:]
		}
		return logs, err
	}
	if keep != nil {
		return keep(tag, logs)
	}
	return bakeGitImage(store, templateID, tag, name, sizeMb, maxSizeMb, rootfsPath, logs, sink)
}

// bakeGitImage hands the image a git build or Railpack made to template-from-docker.sh
// (--skip-pull). logs is the build's log so far.
func bakeGitImage(store *buildStore, templateID, localTag, name string, sizeMb, maxSizeMb int, rootfsPath, logs string, sink func([]byte)) (string, error) {
	scriptCandidates := []string{
		os.Getenv("PT_TEMPLATE_BUILDER"),
		"/home/ubuntu/platinum/infra/scripts/template-from-docker.sh",
		"/opt/platinum/infra/scripts/template-from-docker.sh",
	}
	var script string
	for _, pth := range scriptCandidates {
		if pth == "" {
			continue
		}
		if _, e := os.Stat(pth); e == nil {
			script = pth
			break
		}
	}
	if script == "" {
		return logs, fmt.Errorf("template-from-docker.sh not found (set PT_TEMPLATE_BUILDER)")
	}
	sargs := maybeSudo(append([]string{"bash", script, localTag, name}, append(append(append(sizeFlags(sizeMb, maxSizeMb), "--skip-pull"), builderUsernsArgs()...), builderRootlessArgs(store)...)...))
	scmd := lowPrioBuildCommand(sargs...)
	sout, serr := runLowPrioBuildTemplate(templateID, sink, scmd)
	logs += "\n---- template-from-docker.sh ----\n" + redactSecrets(string(sout))
	if len(logs) > 32*1024 {
		logs = "…(truncated)…\n" + logs[len(logs)-32*1024:]
	}
	if serr != nil {
		return logs, rootfsBuildFailure(serr, string(sout))
	}
	if _, statErr := os.Stat(rootfsPath); statErr != nil {
		return logs, fmt.Errorf("rootfs missing at %s: %w", rootfsPath, statErr)
	}
	return logs, nil
}
