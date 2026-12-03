# syntax=docker/dockerfile:1
# Build from the release rehearsal builder, which contains the patched host,
# copied adapter, Go dependencies and the normal pre-upgrade injectived binary.
ARG BUILDER_IMAGE=local/cardano-rehearsal-builder
FROM ${BUILDER_IMAGE} AS candidate
COPY cardano_rehearsal.go /injective/injective-chain/app/cardano_rehearsal.go
WORKDIR /injective
RUN --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,target=/go/pkg/mod \
    GOTOOLCHAIN=go1.26.11 GOWORK=off CGO_CFLAGS="-O2 -D__BLST_PORTABLE__" \
    go build -p 2 -mod=readonly -o /candidate/injectived ./cmd/injectived
FROM scratch AS binaries
COPY --from=candidate /usr/local/bin/injectived /old/injectived
COPY --from=candidate /candidate/injectived /candidate/injectived
