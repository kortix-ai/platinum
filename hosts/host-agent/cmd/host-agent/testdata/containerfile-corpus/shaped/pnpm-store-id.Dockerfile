# Written for this test, in the shape of pnpm's documented cache mount
# (https://pnpm.io/docker) with the store id pulled into an ARG.
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-slim AS base
ARG PNPM_STORE_ID=pnpm-store
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
FROM base AS deps
ARG PNPM_STORE_ID
RUN --mount=type=cache,id=${PNPM_STORE_ID},target=/pnpm/store pnpm install --prod --frozen-lockfile
FROM base AS build
ARG PNPM_STORE_ID
RUN --mount=type=cache,id=${PNPM_STORE_ID},target=/pnpm/store pnpm install --frozen-lockfile
COPY . .
RUN pnpm run build
FROM base
COPY --from=deps /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
CMD ["pnpm", "start"]
