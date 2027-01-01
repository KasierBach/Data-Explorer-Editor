# ──────────────────────────────────────────────
# Data Explorer – Server Dockerfile (multi-stage)
# ──────────────────────────────────────────────

# ── Stage 1: Build ───────────────────────────
# Base image pinned by digest for supply-chain reproducibility.
# Update deliberately: docker buildx imagetools inspect node:22-alpine
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS build

# Install openssl for Prisma + native deps
RUN apk add --no-cache openssl

WORKDIR /app

# Copy package files first for better cache
COPY package*.json ./
COPY prisma ./prisma/
COPY prisma.config.ts ./

# Install ALL dependencies (including devDependencies for build)
RUN npm ci

# Copy source code
COPY . .

# Generate Prisma client and build NestJS
RUN npm run build

# Prune devDependencies – only production deps remain
RUN npm prune --omit=dev

# Package the compute engine only for the worker target.
FROM build AS pipeline-assets
RUN npm ci --omit=dev --prefix workers/pipelines && \
    node workers/pipelines/prepare-samples.cjs /app/pipeline-fixtures

# ── Stage 2: Runtime ─────────────────────────
# Base image pinned by digest for supply-chain reproducibility.
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS runtime

# Upgrade OS packages to pick up security patches (e.g. CVE fixes in tar/busybox)
RUN apk upgrade --no-cache
# Install openssl for Prisma + wget for healthcheck
RUN apk add --no-cache openssl wget

WORKDIR /app

# Run as non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

ENV NODE_ENV=production
ENV PORT=3001

# Copy built assets from build stage
COPY --from=build --chown=appuser:appgroup /app/dist ./dist
COPY --from=build --chown=appuser:appgroup /app/node_modules ./node_modules
COPY --from=build --chown=appuser:appgroup /app/package*.json ./
COPY --from=build --chown=appuser:appgroup /app/prisma ./prisma

# Copy entrypoint script
COPY --chown=appuser:appgroup --chmod=755 docker-entrypoint.sh /app/docker-entrypoint.sh

# Remove the bundled npm/corepack/yarn toolchains: the runtime only needs
# `node` itself. This eliminates ~11 HIGH/CRITICAL CVEs that Trivy flags in
# the npm toolchain shipped inside the node base image (tar, brace-expansion,
# pacote, sigstore, ...), none of which the application uses at runtime.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-v1.22.22 /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Prepare the shared artifact path for the non-root user.
RUN mkdir -p /var/lib/data-explorer/pipelines/runs && \
    chown -R appuser:appgroup /var/lib/data-explorer

USER appuser

# Expose backend port
EXPOSE 3001

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://localhost:3001/api/health || exit 1

# Start the application via entrypoint
ENTRYPOINT ["/app/docker-entrypoint.sh"]

# Use this explicit target for the separate batch service.
FROM runtime AS pipeline-worker
COPY --from=pipeline-assets --chown=appuser:appgroup /app/workers/pipelines/node_modules ./workers/pipelines/node_modules
COPY --from=pipeline-assets --chown=appuser:appgroup /app/workers/pipelines/duckdb-job.cjs /app/workers/pipelines/duckdb-postgres.cjs /app/workers/pipelines/duckdb-steps.cjs ./workers/pipelines/
COPY --from=pipeline-assets --chown=appuser:appgroup /app/pipeline-fixtures/samples ./pipeline-samples
ENV PIPELINE_WORKER_ROOT=/var/lib/data-explorer/pipelines
ENV PIPELINE_SAMPLE_DIR=/app/pipeline-samples
HEALTHCHECK NONE
ENTRYPOINT ["node", "/app/dist/src/pipelines/pipeline-worker.main.js"]

# Preserve the default API image and entrypoint.
FROM runtime AS api
