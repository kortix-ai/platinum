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
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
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
	regexp.MustCompile(`gh[opsu]_[A-Za-z0-9]{30,}`),  // GitHub PATs
	regexp.MustCompile(`xox[abp]-[A-Za-z0-9-]{20,}`), // Slack tokens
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
	// Idle-class the chunk read (whole 6-20 GB rootfs) + local-cache writes so a
	// build's CAS upload can't starve a co-resident guest boot's disk I/O — the
	// in-process counterpart to the build subprocess ionice (see buildio.go).
	manifest, err := cas.ChunkAndUpload(uctx, s3Client, rootfsPath, templateID, cas.UploadOptions{
		LowerIOPriority: ioprioSetIdleSelf,
	})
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
		"manifestS3Key":  cas.ManifestKey(s3Client.KeyPrefix(), templateID),
		"manifestSha256": manSha,
		"chunkSize":      manifest.ChunkSize,
		"totalSizeBytes": manifest.TotalSize,
		"chunkCount":     manifest.ChunkCount,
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

func buildTemplateFromImage(templateID, templateName, image, entrypoint string, sizeMb, maxSizeMb int, rootfsPath string) (string, error) {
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
	defer prunePodmanImages()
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
	acquireBuildSlot()
	defer releaseBuildSlot()
	// Invoke via `bash <script>` so we don't depend on a +x bit. Also wrap with
	// sudo if we aren't root — Cloud Hypervisor + podman + chroot all need privs.
	// nice/ionice the whole build tree to the idle I/O class so its disk I/O can
	// NEVER starve a booting guest's vsock bring-up (see lowPrioBuildCommand).
	args := append([]string{"bash", script, image, templateName}, sizeFlags(sizeMb, maxSizeMb)...)
	if entrypoint != "" {
		args = append(args, "--entrypoint", entrypoint)
	}
	args = maybeSudo(args)
	log.Printf("[host-agent] template-build: %s template=%s image=%s", script, templateName, image)
	cmd := lowPrioBuildCommand(args...)
	// INVM_AGENT path is normally root-only (/var/platinum/data/builds/...). Forward
	// the env var so the script picks up a custom location if set.
	cmd.Env = append(os.Environ(), "INVM_AGENT="+os.Getenv("INVM_AGENT"))
	out, err := runLowPrioBuild(cmd)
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
// Step ops: env / workdir / user / run / pip / npm / apt / copy.
// Anything unknown is silently skipped — callers should send valid ops.
func buildTemplateFromSpec(templateID, name, baseImage string, steps []map[string]any, entrypoint string, sizeMb, maxSizeMb int, rootfsPath string) (string, error) {
	if err := ensureGuestModulesForBuild(); err != nil {
		return err.Error(), err
	}
	// Bound concurrent builds so a storm can't saturate the disk (buildio.go).
	acquireBuildSlot()
	defer releaseBuildSlot()
	// Prune the just-built aec-build/* image (+ any other unused images) once the
	// build finishes — the store must not accumulate (2026-07-07 root-disk-full).
	defer prunePodmanImages()
	work, err := os.MkdirTemp("", "aec-build-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(work)

	var df strings.Builder
	df.WriteString("FROM " + baseImage + "\n")
	for i, st := range steps {
		op, _ := st["op"].(string)
		switch op {
		case "env":
			df.WriteString(fmt.Sprintf("ENV %s=%q\n", str(st["key"]), str(st["value"])))
		case "workdir":
			df.WriteString("WORKDIR " + str(st["path"]) + "\n")
		case "user":
			df.WriteString("USER " + str(st["user"]) + "\n")
		case "run":
			df.WriteString("RUN " + str(st["cmd"]) + "\n")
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
		}
	}
	if entrypoint != "" {
		df.WriteString("CMD [\"sh\", \"-c\", " + jsonStr(entrypoint) + "]\n")
	}

	dockerfile := df.String()
	if err := os.WriteFile(filepath.Join(work, "Dockerfile"), []byte(dockerfile), 0644); err != nil {
		return dockerfile, err
	}

	localTag := "aec-build/" + name + ":" + ulidShort()
	log.Printf("[host-agent] spec-build: podman build -t %s (workdir %s)", localTag, work)
	// --network=host: a build only needs outbound internet (apt/pip/npm), never an
	// isolated netns. Routing RUN steps through the host net skips netavark's
	// per-build bridge setup, which under netavark 1.4.0 intermittently races on
	// its iptables/nft chains ("Chain already exists") and fails the whole build —
	// a transient host glitch that then sticks as a cached build_failed template.
	// Idle-class I/O (see lowPrioBuildCommand): podman's layer extraction + overlay
	// writes must not starve a co-resident guest boot's disk I/O.
	args := maybeSudo(append([]string{"podman", "build", "--network=host"}, append(podmanCgroupParentArgs(), "-t", localTag, "--no-cache=false", work)...))
	bcmd := lowPrioBuildCommand(args...)
	bout, berr := runLowPrioBuild(bcmd)
	logs := redactSecrets(dockerfile + "\n\n---- podman build ----\n" + string(bout))
	if berr != nil {
		if len(logs) > 32*1024 {
			logs = logs[len(logs)-32*1024:]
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
	if entrypoint != "" {
		sargs = append(sargs, "--entrypoint", entrypoint)
	}
	sargs = maybeSudo(sargs)
	scmd := lowPrioBuildCommand(sargs...) // idle I/O class → never starves a guest boot
	scmd.Env = append(os.Environ(), "INVM_AGENT="+os.Getenv("INVM_AGENT"))
	sout, serr := runLowPrioBuild(scmd)
	logs += "\n---- template-from-docker.sh ----\n" + redactSecrets(string(sout))
	if len(logs) > 32*1024 {
		logs = "…(truncated)…\n" + logs[len(logs)-32*1024:]
	}
	if serr != nil {
		return logs, fmt.Errorf("rootfs build: %w", serr)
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
func buildTemplateFromContext(ctx context.Context, templateID, name, contextS3Key, dockerfile, entrypoint string, sizeMb, maxSizeMb int, rootfsPath string) (string, error) {
	// Bound concurrent builds so a storm can't saturate the disk (buildio.go).
	acquireBuildSlot()
	defer releaseBuildSlot()
	// Prune the just-built aec-build/* image (+ any other unused images) once the
	// build finishes — the store must not accumulate (2026-07-07 root-disk-full).
	// This is the kortix-default base build path.
	defer prunePodmanImages()
	if s3Client == nil {
		return "", fmt.Errorf("S3 not configured on this host")
	}
	if err := ensureGuestModulesForBuild(); err != nil {
		return err.Error(), err
	}
	work, err := os.MkdirTemp("", "aec-ctx-*")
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
	// Idle-class I/O: extracting a large build context (baked binaries) is heavy
	// disk write that must not starve a co-resident guest boot (lowPrioBuildCommand).
	if out, err := runLowPrioBuild(lowPrioBuildCommand("tar", "-xzf", tarPath, "-C", ctxDir)); err != nil {
		return string(out), fmt.Errorf("extract build context: %w: %s", err, out)
	}

	df := dockerfile
	if df == "" {
		df = "Dockerfile"
	}

	// 3. podman build.
	localTag := "aec-build/" + name + ":" + ulidShort()
	log.Printf("[host-agent] context-build: podman build -t %s -f %s (ctx %s)", localTag, df, ctxDir)
	// host net — see spec-build (avoids netavark chain race). idle I/O class via
	// lowPrioBuildCommand → the build's disk I/O never starves a guest boot.
	bargs := maybeSudo(append([]string{"podman", "build", "--network=host"}, append(podmanCgroupParentArgs(), "-t", localTag, "-f", filepath.Join(ctxDir, df), ctxDir)...))
	bcmd := lowPrioBuildCommand(bargs...)
	bout, berr := runLowPrioBuild(bcmd)
	logs := redactSecrets("---- podman build ----\n" + string(bout))
	if berr != nil {
		if len(logs) > 32*1024 {
			logs = logs[len(logs)-32*1024:]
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
	sargs = maybeSudo(sargs)
	scmd := lowPrioBuildCommand(sargs...) // idle I/O class → never starves a guest boot
	scmd.Env = append(os.Environ(), "INVM_AGENT="+os.Getenv("INVM_AGENT"))
	sout, serr := runLowPrioBuild(scmd)
	logs += "\n---- template-from-docker.sh ----\n" + redactSecrets(string(sout))
	if len(logs) > 32*1024 {
		logs = "…(truncated)…\n" + logs[len(logs)-32*1024:]
	}
	if serr != nil {
		return logs, fmt.Errorf("rootfs build: %w", serr)
	}
	if _, statErr := os.Stat(rootfsPath); statErr != nil {
		return logs, fmt.Errorf("rootfs missing at %s: %w", rootfsPath, statErr)
	}
	return logs, nil
}
