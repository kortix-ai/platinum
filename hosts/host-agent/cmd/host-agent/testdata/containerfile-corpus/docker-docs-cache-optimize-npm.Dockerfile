# source: https://docs.docker.com/build/cache/optimize/
# code block at line 210 of https://raw.githubusercontent.com/docker/docs/main/content/manuals/build/cache/optimize.md (fetched 2026-11-16)
FROM node:latest
WORKDIR /app
RUN --mount=type=cache,target=/root/.npm npm install
