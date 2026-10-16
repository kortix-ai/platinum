#!/usr/bin/env bash
#
# setup-inference-node.sh — one-command provisioning for a Platinum inference node.
#
# Brings a bare Ubuntu 22.04 + NVIDIA-driver GPU box from nothing to a serving
# OpenAI-compatible endpoint for GLM-5.3-Flash (EXL3 4bpw) via TabbyAPI/ExLlamaV3.
# Idempotent: safe to re-run (skips finished steps). Proven on 4×A6000 (Sesterce),
# ~30-32 tok/s single-stream with MTP.
#
# Usage:   bash setup-inference-node.sh
# Point Platinum at it:  PT_INFERENCE_UPSTREAM_URL=http://<ip>:5000
#                        PT_INFERENCE_UPSTREAM_TOKEN=<api_key from ~/tabbyAPI/api_tokens.yml>
#
set -euo pipefail

# ── knobs ────────────────────────────────────────────────────────────────────
MODEL_REPO="${MODEL_REPO:-Mia-AiLab/GLM-5.3-Flash-EXL3-4bpw-TensorFold}"
MODEL_DIR="${MODEL_DIR:-$HOME/models/glm53-exl3-4bpw}"
VENV="${VENV:-$HOME/inf}"
TABBY="${TABBY:-$HOME/tabbyAPI}"
PORT="${PORT:-5000}"
BIND="${BIND:-0.0.0.0}"
MAX_SEQ_LEN="${MAX_SEQ_LEN:-32768}"
DRAFT_NUM_TOKENS="${DRAFT_NUM_TOKENS:-2}"   # 2 measured fastest on 4×A6000 (lossless MTP)

log(){ printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }

# ── 1. system deps ───────────────────────────────────────────────────────────
log "system deps"
export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -y
sudo apt-get install -y build-essential git python3-venv python3-dev aria2

# ── 2. venv + matching torch/exllamav3 via TabbyAPI's own extra ──────────────
# IMPORTANT: install torch THROUGH tabbyAPI[cu12]. It pins the exact torch build
# (2.9.0+cu128) that the prebuilt exllamav3 wheel targets. Installing a newer torch
# first (e.g. the cu128 index's default 2.14+cu130) leaves no matching exllamav3
# wheel and no nvcc to compile — the trap this ordering avoids.
log "python venv + TabbyAPI[cu12] (pulls matching torch + exllamav3 wheel)"
python3 -m venv "$VENV"
"$VENV/bin/pip" -q install -U pip wheel setuptools
[ -d "$TABBY/.git" ] || git clone -q https://github.com/theroyallab/tabbyAPI "$TABBY"
( cd "$TABBY" && "$VENV/bin/pip" install ".[cu12]" )
"$VENV/bin/pip" -q install -U "huggingface_hub[cli]"
"$VENV/bin/python" -c "import torch,exllamav3; print('torch',torch.__version__,'gpus',torch.cuda.device_count())"

# ── 3. model (resumable) ─────────────────────────────────────────────────────
log "download model $MODEL_REPO (~165 GB, resumable)"
mkdir -p "$MODEL_DIR"
HF_XET_HIGH_PERFORMANCE=1 "$VENV/bin/hf" download "$MODEL_REPO" --local-dir "$MODEL_DIR"

# ── 4. config (pipeline autosplit + MTP; no NVLink here so NOT tensor_parallel) ─
log "write config.yml"
cat > "$TABBY/config.yml" <<CFG
network:
  host: $BIND
  port: $PORT
  disable_auth: false

model:
  model_dir: $(dirname "$MODEL_DIR")
  model_name: $(basename "$MODEL_DIR")
  max_seq_len: $MAX_SEQ_LEN
  cache_size: $MAX_SEQ_LEN
  # 4 GPUs on PCIe/PHB (no NVLink): tensor_parallel crashes (sync timeout).
  # Pipeline autosplit is the stable path here.
  tensor_parallel: false
  gpu_split_auto: true

draft_model:
  draft_mode: mtp
  draft_num_tokens: $DRAFT_NUM_TOKENS
CFG

# ── 5. serve ─────────────────────────────────────────────────────────────────
log "start server"
pkill -f "$TABBY/.*main.py" 2>/dev/null || true
pkill -f "main.py" 2>/dev/null || true
sleep 3
( cd "$TABBY" && nohup "$VENV/bin/python" main.py > "$HOME/tabby.log" 2>&1 & )
for i in $(seq 1 90); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/v1/models" 2>/dev/null || true)
  { [ "$code" = "200" ] || [ "$code" = "401" ]; } && break
  sleep 5
done

log "done"
echo "endpoint:  http://$BIND:$PORT  (OpenAI-compatible under /v1)"
echo "api token: $(awk '/^api_key/{print \$2}' "$TABBY/api_tokens.yml" 2>/dev/null | tr -d '\"' | sed 's/./*/g')  (see $TABBY/api_tokens.yml)"
echo "logs:      $HOME/tabby.log"
