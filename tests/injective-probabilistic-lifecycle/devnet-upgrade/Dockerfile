# syntax=docker/dockerfile:1
# Use the repository root as the build context.
FROM golang:1.26.11-bookworm AS source
WORKDIR /injective
ADD https://github.com/InjectiveFoundation/injective-core.git#6632cef271f7482f39f9c5d4b085adc1370e8b7e /injective
ENV GOWORK=off CGO_CFLAGS="-O2 -D__BLST_PORTABLE__"

FROM source AS first-install
RUN --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,target=/go/pkg/mod \
    go build -p 2 -mod=readonly -o /out/injectived ./cmd/injectived && \
    mkdir -p /out/lib && \
    cp "$(go list -m -f '{{.Dir}}' github.com/CosmWasm/wasmvm/v2)"/internal/api/libwasmvm.*.so /out/lib/

FROM source AS populated
COPY cosmos/cardano-probabilistic-light-client-core /release/cosmos/cardano-probabilistic-light-client-core
COPY cosmos/cardano-probabilistic-light-client-v8 /release/cosmos/cardano-probabilistic-light-client-v8
COPY chains/cosmos/patch_cardano_probabilistic_light_client.sh /release/patch.sh
RUN --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,target=/go/pkg/mod \
    sh /release/patch.sh /injective /release && go mod tidy && \
    go build -p 2 -mod=readonly -o /out/injectived ./cmd/injectived

FROM populated AS candidate
COPY tests/injective-probabilistic-lifecycle/devnet-upgrade/cardano_rehearsal.go /injective/injective-chain/app/
RUN --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,target=/go/pkg/mod \
    go build -p 2 -mod=readonly -o /out/injectived ./cmd/injectived

FROM scratch AS binaries
COPY --from=first-install /out/lib/ /lib/
COPY --from=first-install /out/injectived /old-install/injectived
COPY --from=populated /out/injectived /old-populated/injectived
COPY --from=candidate /out/injectived /candidate/injectived
