# qa-recorder — headless flow recording for Platinum flowcheck runs.
# Playwright's official image ships Chromium + all shared libs + fonts + a working headless-shell.
FROM mcr.microsoft.com/playwright:v1.62.1-noble

# Real ffmpeg for H.264 — Slack only inline-plays MP4/H.264; Playwright's bundled ffmpeg is VP8-only.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

WORKDIR /qa
# npm playwright version MUST match the image tag, or it re-downloads browsers at runtime.
RUN npm init -y >/dev/null && npm i playwright@1.62.1

COPY harness.mjs /qa/harness.mjs

CMD ["sleep", "infinity"]
