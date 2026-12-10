FROM node:22-bookworm-slim@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436 AS dependencies

WORKDIR /workspace/dapps/ibc-transfer/client

ENV HUSKY=0
ENV NEXT_TELEMETRY_DISABLED=1

COPY dapps/ibc-transfer/client/package.json dapps/ibc-transfer/client/package-lock.json ./
COPY packages/cardano-ibc-planner /workspace/packages/cardano-ibc-planner
COPY packages/cardano-ibc-trace-registry /workspace/packages/cardano-ibc-trace-registry
COPY packages/cardano-ibc-tx-builder /workspace/packages/cardano-ibc-tx-builder
COPY packages/cardano-ibc-tx-builder-runtime /workspace/packages/cardano-ibc-tx-builder-runtime

# Runtime source imports the transaction builder's compiled submodules.
RUN npm ci --prefix /workspace/packages/cardano-ibc-tx-builder \
  && npm run --prefix /workspace/packages/cardano-ibc-tx-builder build \
  && rm -rf /workspace/packages/cardano-ibc-tx-builder/node_modules

# The peer graph still contains legacy constraints, but the committed lockfile
# makes the accepted resolution reproducible.
RUN npm ci --ignore-scripts --legacy-peer-deps \
  && ln -sfn /workspace/dapps/ibc-transfer/client/node_modules /workspace/packages/node_modules

FROM dependencies AS build

ARG BASE_PATH=""
ENV BASE_PATH=${BASE_PATH}

COPY dapps/ibc-transfer/client ./
RUN npm run test \
  && npm run build -- --no-lint \
  && npm run test:runtime-image

FROM node:22-bookworm-slim@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436 AS runtime

ARG BASE_PATH=""
ENV HOSTNAME=0.0.0.0
ENV IBC_TRANSFER_BASE_PATH=${BASE_PATH}
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000

WORKDIR /app

# Standalone output contains only traced production dependencies. Deployment
# values are served by /api/runtime-config, so this image is never rebuilt on
# container startup.
COPY --from=build --chown=node:node /workspace/dapps/ibc-transfer/client/.next/standalone ./
COPY --from=build --chown=node:node /workspace/dapps/ibc-transfer/client/.next/static /app/dapps/ibc-transfer/client/.next/static
COPY --from=build --chown=node:node /workspace/dapps/ibc-transfer/client/public /app/dapps/ibc-transfer/client/public
# Server-side WebAssembly is outside Next's traced standalone files.
COPY --from=build --chown=node:node /workspace/dapps/ibc-transfer/client/.next/server/chunks/static /app/dapps/ibc-transfer/client/.next/server/chunks/static
RUN ln -sfn chunks/static /app/dapps/ibc-transfer/client/.next/server/static

RUN mkdir -p /var/lib/ibc-governance && chown node:node /var/lib/ibc-governance
ENV IBC_TRANSFER_GOVERNANCE_DIR=/var/lib/ibc-governance

USER node
EXPOSE 3000

CMD ["node", "dapps/ibc-transfer/client/server.js"]
