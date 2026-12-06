FROM node:24-bookworm-slim
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY apps/candidate-service/package.json apps/candidate-service/
COPY apps/frontend/package.json apps/frontend/
COPY workers/admit-card-worker/package.json workers/admit-card-worker/
COPY workers/allocation-worker/package.json workers/allocation-worker/
COPY workers/scoring-worker/package.json workers/scoring-worker/
RUN npm ci --no-audit --no-fund

COPY --chown=node:node . .
RUN npm run build --workspace=frontend
RUN install -d -o node -g node /simulator-data
USER node
CMD ["node", "--import", "tsx", "apps/candidate-service/src/server.ts"]
