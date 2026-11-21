# Written for this test: a Go build whose cache ids come from an optional ARG
# with a ${VAR:-default}, keyed by the platform args.
FROM golang:1.23 AS build
ARG GO_CACHE_ID
ARG TARGETOS TARGETARCH
WORKDIR /src
RUN --mount=type=cache,id=${GO_CACHE_ID:-gomod},target=/go/pkg/mod \
    --mount=type=bind,source=go.mod,target=go.mod \
    --mount=type=bind,source=go.sum,target=go.sum \
    go mod download
RUN --mount=type=cache,id=${GO_CACHE_ID:-gomod},target=/go/pkg/mod \
    --mount=type=cache,id=${GO_CACHE_ID:-gobuild}-${TARGETOS}-${TARGETARCH},target=/root/.cache/go-build \
    --mount=type=bind,target=. \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /out/app ./cmd/app
FROM gcr.io/distroless/static
COPY --from=build /out/app /app
ENTRYPOINT ["/app"]
