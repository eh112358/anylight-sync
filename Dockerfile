# Build stage: compile TypeScript and native deps (better-sqlite3) for Alpine/musl
FROM node:20-alpine AS builder
WORKDIR /app

# better-sqlite3 needs a native compile on Alpine (no matching prebuild for musl)
RUN apk add --no-cache python3 make g++

COPY package*.json ./
RUN npm install

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# Drop devDependencies so the runtime image stays lean
RUN npm prune --omit=dev

# Runtime stage: copy compiled JS + already-built native modules (no toolchain needed)
FROM node:20-alpine AS runtime
WORKDIR /app

# Run as a non-root user for security
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# The SQLite database + liveness heartbeat live here — mount a PVC at /data in k8s
RUN mkdir -p /data && chown appuser:appgroup /data

USER appuser

ENV NODE_ENV=production

CMD ["node", "dist/index.js"]
