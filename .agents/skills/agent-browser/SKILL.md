---
name: agent-browser
description: "Record and verify Platinum browser flows on local or Development with synthetic data."
---

# Browser proof

Read the installed CLI's matching guide before commands:
`agent-browser skills get core`; for recording also
`agent-browser skills get core --ref references/video-recording.md`.
Install if missing: `npm i -g agent-browser && agent-browser install`.

Use your own named session (`agent-browser session id --scope worktree --prefix pr-demo`)
and pass `--session <name>` on every command. Open the local stack or
https://dev.platinum.dev, snapshot -i, act by current @eN refs, wait for the visible result,
then snapshot again. API proof targets https://api-dev.platinum.dev, not Production.
Sign in before recording; never capture credentials, tokens or customer data.

Save absolute paths in ignored output/pr/. `record start <absolute-demo.mp4>` then drive
one flow and `record stop`; `screenshot <absolute-step.png>` for every step and final
result. Check DOM/network behavior, not just pixels. Inspect every image and extracted
video frame before upload (ffmpeg); use synthetic fixtures only. Follow create-pr for
attachments and read-back verification. Close your own browser session when done.
