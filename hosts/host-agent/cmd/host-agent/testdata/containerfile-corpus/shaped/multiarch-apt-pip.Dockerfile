# Written for this test, in the shape of multi-arch Dockerfiles that key their
# caches by platform (moby's id=...-$TARGETPLATFORM, vllm's id=...-${TARGETARCH}).
ARG PYTHON_VERSION=3.12
FROM python:${PYTHON_VERSION}-slim
ARG TARGETARCH
ARG PYTHON_VERSION
RUN rm -f /etc/apt/apt.conf.d/docker-clean
RUN --mount=type=cache,id=apt-cache-$TARGETARCH,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lib-$TARGETARCH,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends build-essential
WORKDIR /app
COPY requirements.txt .
RUN --mount=type=cache,id=pip-${PYTHON_VERSION}-${TARGETARCH},target=/root/.cache/pip \
    pip install -r requirements.txt
COPY . .
CMD ["python", "-m", "app"]
