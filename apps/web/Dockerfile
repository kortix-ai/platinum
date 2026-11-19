# Platinum web console.
#
# Build from the REPOSITORY ROOT: the build syncs the docs pages from docs/ and
# skills/ into the app, and some pages read files under ptxp/ and reports/.
#
#   docker build -f apps/web/Dockerfile -t platinum-console:dev .
#
# Built without the NEXT_PUBLIC_API_ORIGIN build arg, the API origin comes from
# NEXT_PUBLIC_API_ORIGIN in the container's environment instead, filled in by
# docker-entrypoint.sh when the container starts. With the arg, it is baked in.
ARG BUN_VERSION=1.4.2

FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /repo/apps/web
COPY apps/web/package.json apps/web/bun.lock ./
# bun applies these at install (package.json patchedDependencies): without them --frozen-lockfile fails.
COPY apps/web/patches ./patches
RUN bun install --frozen-lockfile
COPY docs /repo/docs
COPY skills /repo/skills
COPY ptxp /repo/ptxp
COPY reports /repo/reports
COPY apps/api/openapi.codegen.json /repo/apps/api/openapi.codegen.json
COPY apps/web ./
# Inlined into the bundle and the proxy rewrites at build time. The default is a
# placeholder that docker-entrypoint.sh replaces at start-up.
ARG NEXT_PUBLIC_API_ORIGIN=http://platinum-api-origin.invalid
# The API reference pages are built from the committed spec: no control plane
# is reachable from the build.
ENV NEXT_PUBLIC_API_ORIGIN=${NEXT_PUBLIC_API_ORIGIN} NEXT_TELEMETRY_DISABLED=1 \
    PT_OPENAPI_SPEC_FILE=/repo/apps/api/openapi.codegen.json
RUN bun run build

FROM oven/bun:${BUN_VERSION}
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=bun:bun /repo/apps/web ./
RUN chmod 0755 /app/docker-entrypoint.sh
USER bun
EXPOSE 3001
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["bun", "run", "start", "--", "--port", "3001", "--hostname", "0.0.0.0"]
