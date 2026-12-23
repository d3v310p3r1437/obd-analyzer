# Backend API image (apps/backend) for the free-cloud pilot (docs/deploy/pilot-free-cloud.md) and any Docker
# host. Build from the repository root:  docker build -f deploy/backend/Dockerfile -t obda-backend .
# Runs the TypeScript sources with tsx, as `pnpm --filter @obda/backend start` does. No secret is baked in:
# every setting comes from the host's environment (deploy/backend/pilot.env.example).
FROM node:24-bookworm-slim

ENV CI=1 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app

# Manifests first, so dependency layers are cached until a manifest or the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/backend/package.json apps/backend/
COPY packages/core/package.json packages/core/
COPY packages/diag-ai/package.json packages/diag-ai/
COPY packages/dtc-kb/package.json packages/dtc-kb/
COPY packages/protocol/package.json packages/protocol/
RUN pnpm install --frozen-lockfile --filter "@obda/backend..."

COPY tsconfig.base.json ./
COPY apps/backend apps/backend
COPY packages/core packages/core
COPY packages/diag-ai packages/diag-ai
COPY packages/dtc-kb packages/dtc-kb
COPY packages/protocol packages/protocol

# Never root at run time. Uid/gid 1000 (node) can read Render Secret Files in /etc/secrets.
RUN chown -R node:node /app
USER node
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=10000
EXPOSE 10000
WORKDIR /app/apps/backend
CMD ["node", "--import", "tsx", "src/main.ts"]
